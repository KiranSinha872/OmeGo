import { describe, it, before, after } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { createStorageQueue } from "../src/server/storage/queue.js";

describe("Phase 8 Durability: Reports Spill-to-Disk and Restart Recovery", () => {
  let tmpDir;

  before(() => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "shuup-durability-test-"));
  });

  after(() => {
    if (tmpDir && fs.existsSync(tmpDir)) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it("spills overdue reports to reports-pending.jsonl (0600) when database is failing", async () => {
    const pendingFile = path.join(tmpDir, "reports-pending.jsonl");
    let currentTime = 1000;
    const timeProvider = () => currentTime;

    // Driver that always fails batchInsert
    const mockDriver = {
      batchInsert: async () => {
        throw new Error("DB_CONNECTION_LOST");
      }
    };

    const queue = createStorageQueue(mockDriver, {
      flushIntervalMs: 50,
      spillThresholdMs: 2000,
      pendingReportsPath: pendingFile,
      timeProvider
    });

    // Enqueue 3 reports at t=1000
    queue.enqueue("report", { reportId: "r-1", category: "urgent_minor_safety", note: "critical 1" });
    queue.enqueue("report", { reportId: "r-2", category: "harassment_hate", note: "critical 2" });

    // First flush at t=1000 fails, but items are not overdue yet
    await queue.flush();
    assert.equal(fs.existsSync(pendingFile), false);
    assert.equal(queue.getStats().pendingReports, 2);

    // Advance clock past spill threshold (t=3500, elapsed = 2500ms > 2000ms)
    currentTime = 3500;
    await queue.flush();

    // Verify reports spilled to disk
    assert.equal(fs.existsSync(pendingFile), true);
    const stat = fs.statSync(pendingFile);
    assert.equal(stat.mode & 0o777, 0o600);

    const content = fs.readFileSync(pendingFile, "utf8");
    const lines = content.trim().split("\n");
    assert.equal(lines.length, 2);
    assert.ok(content.includes("r-1"));
    assert.ok(content.includes("r-2"));

    // Spilled reports were safely cleared from memory queue
    assert.equal(queue.getStats().pendingReports, 0);
    assert.equal(queue.getStats().spilledReports, 2);
  });

  it("simulated restart imports reports-pending.jsonl, writes to DB, and deletes the file", async () => {
    const pendingFile = path.join(tmpDir, "reports-restart-test.jsonl");
    fs.writeFileSync(
      pendingFile,
      JSON.stringify({ reportId: "survived-1", category: "urgent_violence_threat", note: "survived power loss" }) + "\n" +
      JSON.stringify({ reportId: "survived-2", category: "spam_bot", note: "survived crash" }) + "\n",
      { mode: 0o600 }
    );

    const inserted = [];
    const recoveredDriver = {
      batchInsert: async (batch) => {
        inserted.push(...batch);
      }
    };

    const restartedQueue = createStorageQueue(recoveredDriver, {
      pendingReportsPath: pendingFile
    });

    // Wait a brief moment for startup recovery or call importPendingReports directly
    const recoveredCount = await restartedQueue.importPendingReports();

    assert.equal(recoveredCount, 2);
    assert.equal(inserted.length, 2);
    assert.equal(inserted[0].data.reportId, "survived-1");
    assert.equal(inserted[1].data.reportId, "survived-2");

    // Verify pending file was unlinked after successful write
    assert.equal(fs.existsSync(pendingFile), false);
  });

  it("refuses append when size cap is reached and never drops silently", async () => {
    const pendingFile = path.join(tmpDir, "reports-sizecap-test.jsonl");
    const mockDriver = {
      batchInsert: async () => {
        throw new Error("DB_OFFLINE");
      }
    };

    // Tiny 50-byte cap
    const queue = createStorageQueue(mockDriver, {
      pendingReportsPath: pendingFile,
      maxPendingFileSize: 50
    });

    assert.throws(() => {
      queue.spillReports([
        { data: { reportId: "r-overflow-1234567890", category: "spam_bot", note: "a".repeat(100) } }
      ]);
    }, /SPILL_FILE_LIMIT_EXCEEDED/);
  });

  it("drain on shutdown spills remaining reports to disk when DB cannot be reached", async () => {
    const pendingFile = path.join(tmpDir, "reports-shutdown-test.jsonl");
    const mockDriver = {
      batchInsert: async () => {
        throw new Error("DB_UNREACHABLE_ON_SHUTDOWN");
      }
    };

    const queue = createStorageQueue(mockDriver, {
      pendingReportsPath: pendingFile
    });

    queue.enqueue("report", { reportId: "r-shutdown-1", category: "nudity_sexual_content", note: "shutdown safety" });

    // Simulate SIGINT / SIGTERM drain with timeout
    await queue.drain({ timeoutMs: 100 });

    // Verify reports were spilled before exit
    assert.equal(fs.existsSync(pendingFile), true);
    const content = fs.readFileSync(pendingFile, "utf8");
    assert.ok(content.includes("r-shutdown-1"));
    assert.equal(queue.getStats().pendingReports, 0);
  });
});
