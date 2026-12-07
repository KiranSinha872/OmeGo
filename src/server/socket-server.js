import { Server } from "socket.io";
import {
  CORS_ORIGIN,
  MATCH_WITH_ANYONE,
  PING_INTERVAL,
  PING_TIMEOUT,
  GHOST_SWEEP_INTERVAL_MS,
  SQLITE_DB_PATH,
  validateStartupConfig
} from "./config.js";
import { validateJoinPayload } from "./compatibility.js";
import { createMatchmaker } from "./matchmaker.js";
import { setupSignaling } from "./signaling.js";
import { createIceManager } from "./ice.js";
import { createSafetyManager } from "./safety.js";
import { createStorageAdapter } from "./storage/index.js";

function isValidEmptyPayload(payload) {
  return !payload || (typeof payload === "object" && !Array.isArray(payload) && Object.keys(payload).length === 0);
}

export function startGhostSweep(
  ioInstance,
  matchmakerInstance,
  safetyInstance,
  intervalMs = GHOST_SWEEP_INTERVAL_MS,
  onSessionEnd = () => {}
) {
  const timer = setInterval(() => {
    const isConnected = (id) => Boolean(ioInstance.sockets.sockets.get(id)?.connected);
    const orphaned = matchmakerInstance.sweepGhosts(isConnected);
    for (const { notifySocketId, sessionId } of orphaned) {
      onSessionEnd(sessionId);
      const socket = ioInstance.sockets.sockets.get(notifySocketId);
      if (socket) {
        socket.leave(`session:${sessionId}`);
        socket.emit("partner-left", { reason: "disconnected" });
      }
    }
    safetyInstance.sweepExpired();
  }, intervalMs);
  timer.unref();
  return timer;
}

let socketServerInstance = null;

export function initSocketServer(httpServer, options = {}) {
  // Prevent duplicate initialization on the same or reloaded server
  if (socketServerInstance && !options.forceNew) {
    return socketServerInstance;
  }

  // Validate required config on startup (exits safely if invalid, no secrets logged)
  if (!options.skipConfigValidation) {
    validateStartupConfig();
  }

  if (MATCH_WITH_ANYONE) {
    console.warn("[WARNING] MATCH_WITH_ANYONE feature flag is enabled. Preference matching is bypassed.");
  }

  const io = options.io || new Server(httpServer, {
    path: options.path || "/socket.io",
    transports: options.transports || ["polling", "websocket"],
    cors: {
      origin: options.corsOrigin || CORS_ORIGIN,
      methods: ["GET", "POST"]
    },
    pingInterval: options.pingInterval || PING_INTERVAL,
    pingTimeout: options.pingTimeout || PING_TIMEOUT,
    maxHttpBufferSize: options.maxHttpBufferSize || 100_000 // 100 KB payload limit
  });

  const safetyManager = options.safetyManager || createSafetyManager();
  const matchmaker = options.matchmaker || createMatchmaker({
    matchWithAnyone: MATCH_WITH_ANYONE,
    isBlocked: safetyManager.isBlocked
  });
  const iceManager = options.iceManager || createIceManager();
  iceManager.warmCache();

  const storageManager = options.storageManager || createStorageAdapter({
    dbPath: options.sqliteDbPath || SQLITE_DB_PATH
  });

  const activeSessionMeta = new Map(); // sessionId -> { startedAt, connectionType }

  function recordSessionEnd(sessionId) {
    const meta = activeSessionMeta.get(sessionId);
    if (!meta) return;
    activeSessionMeta.delete(sessionId);
    const endedAt = Date.now();
    const durationSeconds = Math.max(0, Math.round((endedAt - meta.startedAt) / 1000));
    storageManager.logCall({
      startedAt: new Date(meta.startedAt).toISOString(),
      endedAt: new Date(endedAt).toISOString(),
      durationSeconds,
      connectionType: meta.connectionType
    });
  }

  // Handshake authentication middleware
  io.use((socket, next) => {
    const result = safetyManager.authenticateHandshake(socket.handshake);
    if (!result.ok) {
      return next(new Error(result.error));
    }
    socket.hashedToken = result.hashedToken;
    socket.clientAddress = result.address;
    socket.limiter = safetyManager.createSocketLimiter();
    next();
  });

  // Track reported connection-stats (capped to avoid memory bloat)
  const reportedStats = new Set();
  function recordStat(key) {
    if (reportedStats.size > 1000) {
      reportedStats.clear();
    }
    reportedStats.add(key);
  }

  async function handleMatchedSession(sessionId, callerId, calleeId) {
    const iceResult = await iceManager.getIceConfig();

    const callerSocket = io.sockets.sockets.get(callerId);
    const calleeSocket = io.sockets.sockets.get(calleeId);

    const callerSession = matchmaker.getSessionInfo(callerId);
    const calleeSession = matchmaker.getSessionInfo(calleeId);

    if (
      !callerSocket ||
      !calleeSocket ||
      !callerSession ||
      !calleeSession ||
      callerSession.sessionId !== sessionId ||
      calleeSession.sessionId !== sessionId
    ) {
      console.log(`[Matchmaker] Partner left before session ${sessionId} could be started`);
      if (matchmaker.hasActiveSession(sessionId)) {
        matchmaker.dissolveSession(sessionId, { recordRecent: false });
      }
      return;
    }

    if (!iceResult.ok) {
      console.warn(`[Matchmaker] Aborted session ${sessionId}: ${iceResult.error}`);
      if (matchmaker.hasActiveSession(sessionId)) {
        matchmaker.dissolveSession(sessionId, { recordRecent: false });
      }

      callerSocket?.emit("queue-status", {
        status: "rejected",
        message: `Call aborted: ${iceResult.error}`
      });
      calleeSocket?.emit("queue-status", {
        status: "rejected",
        message: `Call aborted: ${iceResult.error}`
      });
      return;
    }

    safetyManager.recordSessionPairing(callerSocket.hashedToken, calleeSocket.hashedToken);

    const { iceServers, iceTransportPolicy } = iceResult;

    callerSocket.join(`session:${sessionId}`);
    callerSocket.emit("matched", {
      sessionId,
      isCaller: true,
      iceServers,
      iceTransportPolicy
    });

    calleeSocket.join(`session:${sessionId}`);
    calleeSocket.emit("matched", {
      sessionId,
      isCaller: false,
      iceServers,
      iceTransportPolicy
    });

    activeSessionMeta.set(sessionId, { startedAt: Date.now(), connectionType: "unknown" });
  }

  // Periodic ghost and safety sweep
  const ghostSweepTimer = startGhostSweep(
    io,
    matchmaker,
    safetyManager,
    options.ghostSweepIntervalMs || GHOST_SWEEP_INTERVAL_MS,
    recordSessionEnd
  );

  io.on("connection", (socket) => {
    console.log(`[Socket] Connected: ${socket.id}`);

    // Rate-limiting middleware: inspect event before dispatch
    socket.use(([event], next) => {
      if (socket.limiter) {
        const check = socket.limiter.checkEvent(event);
        if (!check.allow) {
          if (check.disconnect) {
            console.warn(`[Safety] Disconnecting flooding socket ${socket.id}`);
            socket.disconnect(true);
          }
          return;
        }
      }
      next();
    });

    // User requests to enter matchmaking queue
    socket.on("join-queue", (payload) => {
      if (safetyManager.checkCooldown(socket.hashedToken)) {
        socket.emit("queue-status", {
          status: "rejected",
          message: "Account temporarily suspended due to safety reports."
        });
        return;
      }

      const validation = validateJoinPayload(payload);

      if (!validation.valid) {
        console.warn(`[Matchmaker] Rejected invalid join-queue payload from ${socket.id}: ${validation.error}`);
        socket.emit("queue-status", {
          status: "rejected",
          message: `Queue entry rejected: ${validation.error}`
        });
        return;
      }

      const isSocketConnected = (id) => Boolean(io.sockets.sockets.get(id)?.connected);
      const onBroadenPrompt = (socketId, waitSeconds) => {
        io.to(socketId).emit("broaden-prompt", { waitSeconds });
      };

      const result = matchmaker.enqueueUser(
        {
          socketId: socket.id,
          identity: validation.identity,
          preferences: validation.preferences,
          hashedToken: socket.hashedToken
        },
        isSocketConnected,
        onBroadenPrompt
      );

      if (result.status === "already_queued_or_in_session") {
        console.log(`[Matchmaker] Ignored duplicate join-queue from ${socket.id}`);
        return;
      }

      if (result.status === "waiting") {
        console.log(`[Matchmaker] User ${socket.id} entered waiting queue`);
        socket.emit("queue-status", {
          status: "waiting",
          message: "Waiting for a compatible partner..."
        });
        return;
      }

      if (result.status === "matched") {
        const { sessionId, callerId, calleeId } = result;
        console.log(`[Matchmaker] Paired ${callerId} (caller) and ${calleeId} (callee). Session: ${sessionId}`);
        handleMatchedSession(sessionId, callerId, calleeId);
      }
    });

    // User opts in to broaden preferences
    socket.on("broaden-accept", (payload) => {
      if (!isValidEmptyPayload(payload)) {
        console.warn(`[Matchmaker] Dropped malformed broaden-accept from ${socket.id}`);
        return;
      }

      const isSocketConnected = (id) => Boolean(io.sockets.sockets.get(id)?.connected);
      const result = matchmaker.broadenAccept(socket.id, isSocketConnected);

      if (result.status === "matched") {
        const { sessionId, callerId, calleeId } = result;
        console.log(`[Matchmaker] Broaden match: paired ${callerId} and ${calleeId}. Session: ${sessionId}`);
        handleMatchedSession(sessionId, callerId, calleeId);
      }
    });

    // User intentionally leaves queue or call
    socket.on("leave-session", (payload) => {
      if (!isValidEmptyPayload(payload)) {
        console.warn(`[Matchmaker] Dropped malformed leave-session payload from ${socket.id}`);
        return;
      }

      console.log(`[Socket] ${socket.id} requested leave-session`);
      const result = matchmaker.leaveSession(socket.id);

      if (result.wasInSession) {
        recordSessionEnd(result.sessionId);
        socket.leave(`session:${result.sessionId}`);
        const partnerSocket = io.sockets.sockets.get(result.partnerId);

        if (partnerSocket && partnerSocket.hashedToken) {
          safetyManager.setGracePeriod(socket.id, result.sessionId, partnerSocket.hashedToken);
          safetyManager.setGracePeriod(result.partnerId, result.sessionId, socket.hashedToken);
        }

        if (partnerSocket) {
          partnerSocket.leave(`session:${result.sessionId}`);
          partnerSocket.emit("partner-left", { reason: "left" });
        }
      }
    });

    // Client reports user for safety violations
    socket.on("report-user", async (payload, callback) => {
      if (!payload || typeof payload !== "object") return;
      const { sessionId, category, note } = payload;
      if (typeof sessionId !== "string" || typeof category !== "string") return;

      let reportedHashedToken = null;
      const session = matchmaker.getActiveSession(sessionId);

      if (session && (session.callerId === socket.id || session.calleeId === socket.id)) {
        reportedHashedToken = session.callerId === socket.id ? session.calleeToken : session.callerToken;
      } else {
        const grace = safetyManager.getGraceRecord(socket.id, sessionId);
        if (grace && grace.sessionId === sessionId) {
          reportedHashedToken = grace.partnerHashedToken;
        }
      }

      if (!reportedHashedToken) {
        if (typeof callback === "function") callback({ ok: false, error: "INVALID_SESSION" });
        return;
      }

      const result = await safetyManager.recordReport({
        sessionId,
        category,
        rawNote: note,
        reporterHashedToken: socket.hashedToken,
        reportedHashedToken
      });

      if (result.ok) {
        storageManager.saveReport({
          reportId: result.reportId,
          sessionId,
          category,
          note,
          reportedAccountId: reportedHashedToken,
          reporterAccountId: socket.hashedToken
        });
      }

      if (typeof callback === "function") {
        callback(result);
      }
    });

    // Client blocks user
    socket.on("block-user", (payload, callback) => {
      if (!payload || typeof payload !== "object") return;
      const { sessionId } = payload;
      if (typeof sessionId !== "string") return;

      let partnerSocketId = null;
      let partnerHashedToken = null;
      const session = matchmaker.getActiveSession(sessionId);

      if (session && (session.callerId === socket.id || session.calleeId === socket.id)) {
        partnerSocketId = session.callerId === socket.id ? session.calleeId : session.callerId;
        partnerHashedToken = session.callerId === socket.id ? session.calleeToken : session.callerToken;
      } else {
        const grace = safetyManager.getGraceRecord(socket.id, sessionId);
        if (grace && grace.sessionId === sessionId) {
          partnerHashedToken = grace.partnerHashedToken;
        }
      }

      if (!partnerHashedToken) {
        if (typeof callback === "function") callback({ ok: false, error: "INVALID_SESSION" });
        return;
      }

      safetyManager.recordBlock(socket.hashedToken, partnerHashedToken);

      if (partnerSocketId) {
        recordSessionEnd(sessionId);
        matchmaker.leaveSession(socket.id, { recordRecent: false });
        const partnerSocket = io.sockets.sockets.get(partnerSocketId);
        if (partnerSocket) {
          partnerSocket.leave(`session:${sessionId}`);
          partnerSocket.emit("partner-left", { reason: "blocked" });
        }
        socket.leave(`session:${sessionId}`);
      }

      if (typeof callback === "function") {
        callback({ ok: true });
      }
    });

    // Client reports WebRTC candidate connection type for telemetry
    socket.on("connection-stats", (payload) => {
      if (
        !payload ||
        typeof payload !== "object" ||
        Array.isArray(payload) ||
        Object.keys(payload).length !== 2 ||
        typeof payload.sessionId !== "string" ||
        !["direct", "relay", "unknown"].includes(payload.connectionType)
      ) {
        console.warn(`[Stats] Dropped invalid connection-stats payload from ${socket.id}`);
        return;
      }

      const session = matchmaker.getSessionInfo(socket.id);
      if (!session || session.sessionId !== payload.sessionId) {
        console.warn(`[Stats] Dropped connection-stats from ${socket.id} for non-matching session ${payload.sessionId}`);
        return;
      }

      const key = `${payload.sessionId}:${socket.id}`;
      if (reportedStats.has(key)) {
        return;
      }
      recordStat(key);

      const meta = activeSessionMeta.get(payload.sessionId);
      if (meta) {
        meta.connectionType = payload.connectionType;
      }

      console.log(`[Stats] Session ${payload.sessionId} reported connectionType: ${payload.connectionType}`);
    });

    // Attach WebRTC signaling router
    setupSignaling(io, socket, matchmaker);

    // Handle client disconnect
    socket.on("disconnect", (reason) => {
      console.log(`[Socket] Disconnected: ${socket.id} (${reason})`);
      safetyManager.releaseConnection(socket.clientAddress);

      const result = matchmaker.disconnectUser(socket.id);

      if (result.wasInSession) {
        recordSessionEnd(result.sessionId);
        const partnerSocket = io.sockets.sockets.get(result.partnerId);
        if (partnerSocket && partnerSocket.hashedToken) {
          safetyManager.setGracePeriod(result.partnerId, result.sessionId, socket.hashedToken);
        }

        if (partnerSocket) {
          partnerSocket.leave(`session:${result.sessionId}`);
          partnerSocket.emit("partner-left", { reason: "disconnected" });
        }
      }

      safetyManager.clearGraceRecord(socket.id);
    });
  });

  // Background prune maintenance
  const initialPruneTimer = setTimeout(() => {
    storageManager.pruneOldData().catch((err) => {
      console.warn("[Storage] Initial startup prune error:", err.message);
    });
  }, 5_000);
  initialPruneTimer.unref();

  const pruneTimer = setInterval(() => {
    storageManager.pruneOldData().catch((err) => {
      console.warn("[Storage] Daily prune error:", err.message);
    });
  }, 24 * 60 * 60 * 1000);
  pruneTimer.unref();

  async function close(timeoutMs = 2000) {
    clearInterval(ghostSweepTimer);
    clearTimeout(initialPruneTimer);
    clearInterval(pruneTimer);
    await storageManager.close({ timeoutMs });
    await new Promise((resolve) => io.close(resolve));
    socketServerInstance = null;
  }

  socketServerInstance = {
    io,
    matchmaker,
    safetyManager,
    iceManager,
    storageManager,
    ghostSweepTimer,
    pruneTimer,
    close
  };

  return socketServerInstance;
}
