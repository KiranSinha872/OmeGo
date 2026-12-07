import http from "node:http";
import fs from "node:fs";
import next from "next";
// Automatically load local .env if present
if (typeof process.loadEnvFile === "function") {
  if (fs.existsSync(".env")) {
    try { process.loadEnvFile(".env"); } catch (_) {}
  } else if (fs.existsSync("backend/.env")) {
    try { process.loadEnvFile("backend/.env"); } catch (_) {}
  }
}

// Development fallback salt if not explicitly set
if (process.env.NODE_ENV !== "production" && (!process.env.SERVER_SALT || process.env.SERVER_SALT.length < 32)) {
  process.env.SERVER_SALT = "dev-salt-at-least-32-chars-long-for-testing-purposes-12345";
}

const { PORT, validateStartupConfig } = await import("./src/server/config.js");
const { initSocketServer } = await import("./src/server/socket-server.js");

const dev = process.env.NODE_ENV !== "production";
const hostname = process.env.HOSTNAME || "0.0.0.0";
let port = PORT;

// Validate configuration prior to boot
try {
  validateStartupConfig({ SERVER_SALT: process.env.SERVER_SALT });
} catch (err) {
  console.error(err.message);
  process.exit(1);
}

const app = next({ dev, hostname, port });
const handle = app.getRequestHandler();

let httpServer = null;
let socketServer = null;

async function bootstrap() {
  await app.prepare();

  httpServer = http.createServer((req, res) => {
    // Security headers
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Referrer-Policy", "no-referrer");

    // Native fast healthcheck
    if (req.method === "GET" && (req.url === "/health" || req.url === "/api/health")) {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok" }));
      return;
    }

    // Forward all application requests to Next.js App Router
    handle(req, res);
  });

  // Attach persistent Socket.IO server to the same HTTP server
  socketServer = initSocketServer(httpServer, {
    corsOrigin: process.env.CORS_ORIGIN || "*"
  });

  function startListening(currentPort) {
    httpServer.listen(currentPort, () => {
      console.log(`> OmeGo Next.js unified full-stack server ready on http://localhost:${currentPort}`);
      console.log(`> Environment: ${dev ? "development" : "production"}`);
    });
  }

  httpServer.on("error", (err) => {
    if (err.code === "EADDRINUSE" && dev) {
      port++;
      console.warn(`> Port ${port - 1} is already in use. Retrying on port ${port}...`);
      setTimeout(() => startListening(port), 100);
    } else {
      console.error("> Server error:", err);
      process.exit(1);
    }
  });

  startListening(port);

  async function shutdown(signal) {
    console.log(`\n> [Server] Received ${signal}. Draining queues and closing gracefully...`);
    try {
      if (socketServer && typeof socketServer.close === "function") {
        await socketServer.close(2000);
      }
      if (httpServer) {
        await new Promise((resolve) => httpServer.close(resolve));
      }
      console.log("> [Server] Clean shutdown complete.");
    } catch (err) {
      console.warn("> [Server] Error during shutdown:", err.message);
    }
    process.exit(0);
  }

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

bootstrap().catch((err) => {
  console.error("> Fatal server boot error:", err);
  process.exit(1);
});
