import assert from "node:assert/strict";
import { once } from "node:events";
import test from "node:test";
import { io } from "socket.io-client";

test("Vercel realtime entry pairs two clients over the deployed function path", { timeout: 8000 }, async (t) => {
  process.env.SQLITE_DB_PATH = ":memory:";
  const { default: server } = await import("../api/realtime.js");
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => server.close());
  const clients = Array.from({ length: 2 }, () => io(`http://127.0.0.1:${server.address().port}`, {
    path: "/api/realtime",
    addTrailingSlash: false,
    transports: ["websocket"],
    reconnection: false,
    auth: { clientToken: crypto.randomUUID() }
  }));
  t.after(() => clients.forEach(client => client.disconnect()));
  await Promise.all(clients.map(client => once(client, "connect")));
  const matches = clients.map(client => once(client, "matched"));
  clients.forEach(client => client.emit("join-queue", { identity: "Man", preferences: ["Anyone"] }));
  const [[first], [second]] = await Promise.all(matches);
  assert.ok(first.sessionId);
  assert.equal(first.sessionId, second.sessionId);
});
