import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn, spawnSync } from "node:child_process";
import { io as ClientIO } from "socket.io-client";

test("startup validates the storage backend loaded from the local environment file", async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), "omego-startup-"));
  t.after(() => rm(cwd, { recursive: true, force: true }));
  await writeFile(join(cwd, ".env"), "STORAGE_BACKEND=sqlite\n");
  const entry = fileURLToPath(new URL("../server.js", import.meta.url));
  const result = spawnSync(process.execPath, [entry], {
    cwd,
    env: {
      NODE_ENV: "production",
      SERVER_SALT: "0123456789abcdef0123456789abcdef",
      SUPABASE_DB_URL: "postgres://localhost/unused"
    },
    encoding: "utf8",
    timeout: 5000
  });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SQLite storage backend is not permitted in production/);
});

test("Custom Next.js Server Run & Shutdown", async () => {
  const testPort = 4055;
  const env = {
    ...process.env,
    NODE_ENV: "development",
    PORT: String(testPort),
    SERVER_SALT: "0123456789abcdef0123456789abcdef", // >= 32 chars
    STORAGE_BACKEND: "sqlite",
    SQLITE_DB_PATH: ":memory:"
  };

  const serverProc = spawn("node", ["server.js"], {
    env,
    stdio: ["pipe", "pipe", "pipe"]
  });

  let serverReady = false;
  let serverOutput = "";

  const readyPromise = new Promise((resolve, reject) => {
    serverProc.stdout.on("data", (chunk) => {
      const text = chunk.toString();
      serverOutput += text;
      if (text.includes("OmeGo Next.js unified full-stack server ready")) {
        serverReady = true;
        resolve();
      }
    });

    serverProc.stderr.on("data", (chunk) => {
      serverOutput += chunk.toString();
    });

    serverProc.on("error", reject);
    serverProc.on("exit", (code) => {
      if (!serverReady) {
        reject(new Error(`Server exited prematurely with code ${code}. Output:\n${serverOutput}`));
      }
    });
  });

  await readyPromise;

  const baseUrl = `http://127.0.0.1:${testPort}`;

  // 1. Health routes
  const healthRes = await fetch(`${baseUrl}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.deepEqual(healthJson, { status: "ok" });

  const apiHealthRes = await fetch(`${baseUrl}/api/health`);
  assert.equal(apiHealthRes.status, 200);
  const apiHealthJson = await apiHealthRes.json();
  assert.deepEqual(apiHealthJson, { status: "ok" });

  // 2. Next.js home page renders HTML
  const homeRes = await fetch(`${baseUrl}/`);
  assert.equal(homeRes.status, 200);
  const homeHtml = await homeRes.text();
  assert.ok(homeHtml.includes("<!DOCTYPE html>"));
  assert.ok(homeHtml.includes("OmeGo"));

  // 3. Socket.IO connection
  const client = ClientIO(baseUrl, {
    auth: { clientToken: "test-client-token-prod-123456" },
    transports: ["websocket"]
  });

  await new Promise((resolve, reject) => {
    client.on("connect", resolve);
    client.on("connect_error", reject);
  });
  assert.equal(client.connected, true);
  client.disconnect();

  // 4. Graceful shutdown
  const exitPromise = new Promise((resolve) => {
    serverProc.on("exit", (code, signal) => {
      resolve({ code, signal });
    });
  });

  serverProc.kill("SIGTERM");
  const exitResult = await exitPromise;
  assert.equal(exitResult.code, 0);
  assert.ok(serverOutput.includes("Clean shutdown complete") || serverOutput.includes("SIGTERM"));
});
