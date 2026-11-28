import test from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { io as ClientIO } from "socket.io-client";
import { initSocketServer } from "../src/server/socket-server.js";
import { createStorageAdapter } from "../src/server/storage/index.js";

test("Next.js & Socket.IO Unified Server Integration", async (t) => {
  let server;
  let socketServer;
  let port;
  let serverUrl;
  let storageManager;

  t.before(async () => {
    // Ephemeral in-memory SQLite storage for test
    storageManager = createStorageAdapter({
      dbPath: ":memory:",
      flushIntervalMs: 10
    });

    server = http.createServer((req, res) => {
      if (req.method === "GET" && (req.url === "/health" || req.url === "/api/health")) {
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ status: "ok" }));
        return;
      }
      res.writeHead(404);
      res.end();
    });

    socketServer = initSocketServer(server, {
      forceNew: true,
      skipConfigValidation: true,
      storageManager,
      corsOrigin: "*",
      ghostSweepIntervalMs: 500
    });

    await new Promise((resolve) => server.listen(0, resolve));
    port = server.address().port;
    serverUrl = `http://127.0.0.1:${port}`;
  });

  t.after(async () => {
    if (socketServer) {
      await socketServer.close(1000);
    }
    if (server) {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  await t.test("HTTP Healthcheck routes respond with status ok", async () => {
    const res1 = await fetch(`${serverUrl}/health`);
    assert.equal(res1.status, 200);
    const body1 = await res1.json();
    assert.deepEqual(body1, { status: "ok" });

    const res2 = await fetch(`${serverUrl}/api/health`);
    assert.equal(res2.status, 200);
    const body2 = await res2.json();
    assert.deepEqual(body2, { status: "ok" });
  });

  await t.test("Socket.IO client authenticates and connects successfully", async () => {
    const client = ClientIO(serverUrl, {
      auth: { clientToken: "test-token-uuid-12345678" },
      transports: ["websocket"]
    });

    await new Promise((resolve, reject) => {
      client.on("connect", resolve);
      client.on("connect_error", reject);
    });

    assert.equal(client.connected, true);
    client.disconnect();
  });

  await t.test("End-to-End Matchmaking, Signaling, Reporting & Blocking", async () => {
    const tokenA = "token-user-a-1234567890";
    const tokenB = "token-user-b-1234567890";

    const clientA = ClientIO(serverUrl, {
      auth: { clientToken: tokenA },
      transports: ["websocket"]
    });
    const clientB = ClientIO(serverUrl, {
      auth: { clientToken: tokenB },
      transports: ["websocket"]
    });

    await Promise.all([
      new Promise((resolve) => clientA.on("connect", resolve)),
      new Promise((resolve) => clientB.on("connect", resolve))
    ]);

    // Matchmaking pairing promise
    const matchPromiseA = new Promise((resolve) => clientA.once("matched", resolve));
    const matchPromiseB = new Promise((resolve) => clientB.once("matched", resolve));

    // Both join queue
    clientA.emit("join-queue", { identity: "Man", preferences: ["Women"] });
    clientB.emit("join-queue", { identity: "Woman", preferences: ["Men"] });

    const [matchA, matchB] = await Promise.all([matchPromiseA, matchPromiseB]);

    assert.equal(matchA.sessionId, matchB.sessionId);
    assert.notEqual(matchA.isCaller, matchB.isCaller);
    assert.ok(Array.isArray(matchA.iceServers));
    assert.ok(matchA.iceTransportPolicy);

    const sessionId = matchA.sessionId;

    // WebRTC Signaling: Offer -> Answer -> ICE Candidate
    const offerPromise = new Promise((resolve) => clientB.once("offer", resolve));
    clientA.emit("offer", {
      sessionId,
      sdp: { type: "offer", sdp: "v=0\r\no=- 1234 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" }
    });
    const receivedOffer = await offerPromise;
    assert.equal(receivedOffer.sessionId, sessionId);
    assert.equal(receivedOffer.sdp.type, "offer");

    const answerPromise = new Promise((resolve) => clientA.once("answer", resolve));
    clientB.emit("answer", {
      sessionId,
      sdp: { type: "answer", sdp: "v=0\r\no=- 5678 2 IN IP4 127.0.0.1\r\ns=-\r\nt=0 0\r\n" }
    });
    const receivedAnswer = await answerPromise;
    assert.equal(receivedAnswer.sessionId, sessionId);
    assert.equal(receivedAnswer.sdp.type, "answer");

    const iceCandidatePromise = new Promise((resolve) => clientB.once("ice-candidate", resolve));
    clientA.emit("ice-candidate", {
      sessionId,
      candidate: { candidate: "candidate:1 1 UDP 2122260223 127.0.0.1 50000 typ host", sdpMid: "0", sdpMLineIndex: 0 }
    });
    const receivedCandidate = await iceCandidatePromise;
    assert.equal(receivedCandidate.sessionId, sessionId);
    assert.ok(receivedCandidate.candidate.candidate);

    // Safety: User A reports User B
    const reportResponse = await new Promise((resolve) => {
      clientA.emit("report-user", {
        sessionId,
        category: "harassment_hate",
        note: "Harassment during call"
      }, resolve);
    });
    assert.equal(reportResponse.ok, true);
    assert.ok(reportResponse.reportId);

    // Safety: User B blocks User A (dissolves session)
    const partnerLeftPromise = new Promise((resolve) => clientA.once("partner-left", resolve));
    const blockResponse = await new Promise((resolve) => {
      clientB.emit("block-user", { sessionId }, resolve);
    });
    assert.equal(blockResponse.ok, true);

    const partnerLeft = await partnerLeftPromise;
    assert.equal(partnerLeft.reason, "blocked");

    clientA.disconnect();
    clientB.disconnect();
  });
});
