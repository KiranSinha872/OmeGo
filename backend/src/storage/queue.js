import fs from "node:fs";
import path from "node:path";

/**
 * Split write queues for non-blocking persistence.
 * - callLogQueue: bounded with oldest-dropped overflow policy under high backpressure.
 * - reportQueue: high-priority safety queue that is NEVER dropped, retrying with backoff.
 * - Durability: Spills overdue reports to disk (backend/data/reports-pending.jsonl, 0600)
 *   when the database is unreachable or on shutdown, re-importing when the database returns.
 */
export function createStorageQueue(database, options = {}) {
  const maxCallLogQueueSize = options.maxCallLogQueueSize || 500;
  const flushIntervalMs = options.flushIntervalMs || 50;
  const maxCallLogRetries = options.maxCallLogRetries || 3;
  const spillThresholdMs = options.spillThresholdMs ?? 5000;
  const pendingReportsPath = options.pendingReportsPath || "backend/data/reports-pending.jsonl";
  const maxPendingFileSize = options.maxPendingFileSize || 10 * 1024 * 1024;
  const timeProvider = options.timeProvider || (() => Date.now());
  const logger = options.logger || console;

  let callLogQueue = [];
  let reportQueue = [];
  let isFlushing = false;
  let timer = null;
  let isClosed = false;
  let consecutiveReportFailures = 0;

  const stats = {
    pendingCallLogs: 0,
    pendingReports: 0,
    totalQueuedCallLogs: 0,
    totalQueuedReports: 0,
    totalFlushed: 0,
    droppedCallLogs: 0,
    writeErrors: 0,
    spilledReports: 0
  };

  function spillReports(items) {
    if (!items || items.length === 0) return 0;
    const resolved = path.resolve(pendingReportsPath);
    const dir = path.dirname(resolved);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    let currentSize = 0;
    if (fs.existsSync(resolved)) {
      try {
        currentSize = fs.statSync(resolved).size;
      } catch (_) {}
    }

    const lines = items.map((r) => JSON.stringify(r.data) + "\n").join("");
    const newBytes = Buffer.byteLength(lines, "utf8");

    if (currentSize + newBytes > maxPendingFileSize) {
      logger.error(`[StorageQueue] Spill file size cap reached (${maxPendingFileSize} bytes). Refusing append to prevent unbounded growth.`);
      throw new Error("SPILL_FILE_LIMIT_EXCEEDED");
    }

    fs.appendFileSync(resolved, lines, { mode: 0o600 });
    try {
      fs.chmodSync(resolved, 0o600);
    } catch (_) {}

    stats.spilledReports += items.length;
    logger.warn(`[StorageQueue] Spilled ${items.length} pending reports to durable disk log: ${pendingReportsPath}`);
    return items.length;
  }

  async function importPendingReports() {
    const resolved = path.resolve(pendingReportsPath);
    if (!fs.existsSync(resolved)) return 0;

    let content = "";
    try {
      content = fs.readFileSync(resolved, "utf8");
    } catch (err) {
      logger.warn("[StorageQueue] Failed to read pending reports file:", err.message);
      return 0;
    }

    const lines = content.split("\n").filter((l) => l.trim().length > 0);
    if (lines.length === 0) {
      try { fs.unlinkSync(resolved); } catch (_) {}
      return 0;
    }

    const records = [];
    for (const line of lines) {
      try {
        records.push(JSON.parse(line));
      } catch (_) {}
    }

    if (records.length === 0) {
      try { fs.unlinkSync(resolved); } catch (_) {}
      return 0;
    }

    const batch = records.map((r) => ({ type: "report", data: r }));
    await database.batchInsert(batch);

    try {
      fs.unlinkSync(resolved);
    } catch (_) {}

    stats.totalFlushed += batch.length;
    logger.info(`[StorageQueue] Successfully imported and cleared ${batch.length} durable pending reports from disk.`);
    return batch.length;
  }

  // Check and import any surviving disk reports on startup
  if (fs.existsSync(path.resolve(pendingReportsPath))) {
    setTimeout(() => {
      importPendingReports().catch((err) => {
        logger.warn("[StorageQueue] Startup pending reports import deferred:", err.message);
      });
    }, 5).unref?.();
  }

  function enqueue(type, data) {
    if (isClosed) {
      if (type === "report") {
        reportQueue.push({ type, data, retries: 0, enqueuedAt: timeProvider() });
        stats.pendingReports = reportQueue.length;
        return true;
      }
      stats.droppedCallLogs += 1;
      return false;
    }

    if (type === "report") {
      reportQueue.push({
        type,
        data,
        retries: 0,
        enqueuedAt: timeProvider()
      });
      stats.totalQueuedReports += 1;
      stats.pendingReports = reportQueue.length;
    } else {
      if (callLogQueue.length >= maxCallLogQueueSize) {
        callLogQueue.shift();
        stats.droppedCallLogs += 1;
        logger.warn(`[StorageQueue] Call log queue capacity reached; 1 oldest call log dropped (total dropped: ${stats.droppedCallLogs})`);
      }

      callLogQueue.push({
        type,
        data,
        retries: 0,
        enqueuedAt: timeProvider()
      });
      stats.totalQueuedCallLogs += 1;
      stats.pendingCallLogs = callLogQueue.length;
    }

    if (!timer && !isFlushing) {
      scheduleFlush(flushIntervalMs);
    }

    return true;
  }

  function scheduleFlush(delayMs) {
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      flush().catch((err) => {
        logger.warn("[StorageQueue] Background flush error:", err.message);
      });
    }, delayMs);

    if (typeof timer.unref === "function") {
      timer.unref();
    }
  }

  async function flush() {
    if (isFlushing || (reportQueue.length === 0 && callLogQueue.length === 0)) return;
    isFlushing = true;

    // Check if previously spilled disk reports can be drained first
    try {
      await importPendingReports();
    } catch (_) {}

    const reportsToFlush = reportQueue.slice(0, 50);
    const callLogsToFlush = callLogQueue.slice(0, 50);
    const batch = [...reportsToFlush, ...callLogsToFlush];

    if (batch.length === 0) {
      isFlushing = false;
      return;
    }

    try {
      await database.batchInsert(batch);

      if (reportsToFlush.length > 0) {
        reportQueue.splice(0, reportsToFlush.length);
        consecutiveReportFailures = 0;
      }
      if (callLogsToFlush.length > 0) {
        callLogQueue.splice(0, callLogsToFlush.length);
      }

      stats.totalFlushed += batch.length;
    } catch (err) {
      stats.writeErrors += 1;
      logger.warn("[StorageQueue] Database batch write error (counter incremented):", err.message);

      // 1. Reports: Increment retry count, NEVER DROP.
      if (reportsToFlush.length > 0) {
        consecutiveReportFailures += 1;
        for (const item of reportsToFlush) {
          item.retries += 1;
        }

        // Durability spill: If reports have been waiting longer than spillThresholdMs, spill to disk
        const now = timeProvider();
        const overdueReports = reportQueue.filter((r) => now - (r.enqueuedAt || now) >= spillThresholdMs);
        if (overdueReports.length > 0) {
          try {
            spillReports(overdueReports);
            reportQueue = reportQueue.filter((r) => now - (r.enqueuedAt || now) < spillThresholdMs);
          } catch (spillErr) {
            logger.error("[StorageQueue] Could not spill reports to disk:", spillErr.message);
          }
        }
      }

      // 2. Call logs: Drop if retry threshold exceeded
      if (callLogsToFlush.length > 0) {
        for (const item of callLogsToFlush) {
          item.retries += 1;
        }
        const failingCallLogs = callLogsToFlush.filter((item) => item.retries > maxCallLogRetries);
        if (failingCallLogs.length > 0) {
          callLogQueue = callLogQueue.filter((item) => item.retries <= maxCallLogRetries);
          stats.droppedCallLogs += failingCallLogs.length;
          logger.warn(`[StorageQueue] Dropped ${failingCallLogs.length} call logs after ${maxCallLogRetries} failed attempts`);
        }
      }

      const backoffMs = Math.min(500 * Math.pow(2, consecutiveReportFailures), 5000);
      scheduleFlush(backoffMs);
      return;
    } finally {
      isFlushing = false;
      stats.pendingReports = reportQueue.length;
      stats.pendingCallLogs = callLogQueue.length;

      if ((reportQueue.length > 0 || callLogQueue.length > 0) && !timer && !isClosed) {
        scheduleFlush(10);
      }
    }
  }

  async function drain({ timeoutMs = 2000 } = {}) {
    isClosed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }

    const start = timeProvider();
    while (reportQueue.length > 0 || callLogQueue.length > 0) {
      if (timeProvider() - start > timeoutMs) {
        logger.warn(`[StorageQueue] Drain timeout reached with ${reportQueue.length} reports and ${callLogQueue.length} call logs pending`);
        break;
      }
      const prevTotal = reportQueue.length + callLogQueue.length;
      await flush();
      if (reportQueue.length + callLogQueue.length === prevTotal) {
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }

    // Durability guarantee: If any reports remain pending after timeout or DB failure on shutdown, spill them to disk
    if (reportQueue.length > 0) {
      try {
        spillReports(reportQueue);
        reportQueue = [];
      } catch (err) {
        logger.error("[StorageQueue] Critical: Failed to spill remaining reports during shutdown:", err.message);
      }
    }
  }

  return {
    enqueue,
    flush,
    drain,
    spillReports,
    importPendingReports,
    getStats: () => ({
      ...stats,
      pendingWrites: reportQueue.length + callLogQueue.length,
      pendingReports: reportQueue.length,
      pendingCallLogs: callLogQueue.length
    })
  };
}
