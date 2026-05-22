#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../src/mcp.js";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const port = Number.parseInt(process.env.ARTIFICE_PORT || "18792", 10);
const host = process.env.ARTIFICE_HOST || "127.0.0.1";
const clientsFile = process.env.ARTIFICE_CLIENTS_FILE || join(__dirname, "..", "clients.json");
const logger = {
  log: (...args) => console.error(...args),
  info: (...args) => console.error(...args),
  warn: (...args) => console.error(...args),
  error: (...args) => console.error(...args),
};

const { server, relay } = createMcpServer(port, clientsFile, host, logger);

function shutdown() {
  relay.close();
  process.exit(0);
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

try {
  await relay.listening;
} catch (err) {
  if (err?.code === "EADDRINUSE") {
    console.error(`[artifice] Relay address already in use: ${host}:${port}`);
    process.exit(1);
  }
  console.error(`[artifice] Relay failed to listen on ${host}:${port}: ${err?.message || err}`);
  process.exit(1);
}

const transport = new StdioServerTransport();
await server.connect(transport);
