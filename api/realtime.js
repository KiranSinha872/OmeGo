import { createServer } from "node:http";
import { initSocketServer } from "../src/server/socket-server.js";

const server = createServer();
initSocketServer(server, { path: "/", transports: ["websocket"] });
export default server;
