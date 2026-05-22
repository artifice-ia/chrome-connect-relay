import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WebSocketServer } from "ws";

function waitForListening(wss) {
  return new Promise((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });
}

test("mcp-server exits on EADDRINUSE without writing stdout", async () => {
  const occupied = new WebSocketServer({ port: 0, host: "127.0.0.1" });
  await waitForListening(occupied);
  const { port } = occupied.address();
  const clientsFile = join(mkdtempSync(join(tmpdir(), "artifice-mcp-test-")), "clients.json");

  const child = spawn(process.execPath, ["bin/mcp-server.js"], {
    cwd: process.cwd(),
    env: {
      ...process.env,
      ARTIFICE_PORT: String(port),
      ARTIFICE_HOST: "127.0.0.1",
      ARTIFICE_CLIENTS_FILE: clientsFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk) => { stdout += chunk; });
  child.stderr.on("data", (chunk) => { stderr += chunk; });

  const code = await new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve) => occupied.close(resolve));

  assert.equal(code, 1);
  assert.equal(stdout, "");
  assert.match(stderr, /Relay address already in use/);
});
