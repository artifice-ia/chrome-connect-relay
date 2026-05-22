# Claude Code Adapter — Design

## What

A standalone MCP server process that exposes relay tools so Claude Code can drive the relay. The relay itself is unchanged — we're adding a second adapter layer on top of it.

Which tools are exposed depends on the pairing trust decision (see Open questions) — at minimum `artifice_status` and `artifice_cdp`; possibly also `artifice_pair`/`artifice_redeem`.

## Process boundary — DECIDED: Option A

The MCP server is the sole relay owner for v1. The OpenClaw plugin is deprecated in MCP deployments. They do not coexist on the same port.

When using Claude Code: run the MCP server process. It owns the relay.
When using OpenClaw: use the plugin as today.

This avoids cross-process port collision on `:18792` and `clients.json` races. Option B (both running simultaneously) requires inter-process coordination — deferred until there's a concrete need.

## Architecture

```
Claude Code CLI
    │ MCP (stdio)
    ▼
bin/mcp-server.js          ← standalone process entry point, transport, lifecycle, shutdown
    │ imports + calls
    ▼
src/mcp.js                 ← McpServer construction + tool handlers (no lifecycle)
    │ calls
    ▼
src/relay.js               ← createRelay factory + CDP_ALLOWED + helpers
    │ WebSocket :18792
    ▼
artifice-connect-extension
    │ CDP
    ▼
Client browser tabs
```

OpenClaw plugin path:
```
OpenClaw
    │ api.registerTool()
    ▼
src/plugin.js              ← OpenClaw register() adapter
    │ calls
    ▼
src/relay.js
```

## File split

### `src/relay.js` (extracted from `index.js`)
Contains everything that has nothing to do with adapters:
- Constants: `RELAY_PORT`, `CLIENTS_FILE`, `PAIRING_CODE_TTL_MS` (and any others present in `index.js` at extraction time — do not invent constants that don't exist yet)
- Helpers: `loadClients`, `saveClients`, `generateToken`, `hashToken`
- `CDP_ALLOWED` set
- `createRelay(port, clientsFile, relayHost)` factory — returns `{ sendCdpCommand, createPairingCode, redeemPairingCode, getStatus, close }`

Exports: `createRelay`, `CDP_ALLOWED`

### `src/plugin.js` (extracted from `index.js`)
The OpenClaw adapter. Imports from `src/relay.js` instead of defining relay inline.

```js
import { createRelay } from "./relay.js";
const relayInstances = new Map(); // per-port singleton guard — plugin concern only

export default function register(api, config = {}) {
  // same as current register() in index.js
  // creates/gets relay, calls api.registerTool() for each tool
}
```

`relayInstances` lives here, not in `relay.js`. It guards repeated `register()` calls within the same OpenClaw process. `mcp.js` doesn't need it — the MCP entry point calls `createRelay` once per process lifetime.

Exports: default `register`

### `src/mcp.js` (new)
The MCP adapter. Uses `McpServer` (high-level class) from the SDK, not the low-level `Server`.

```js
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createRelay } from "./relay.js";

export function createMcpServer(port, clientsFile, relayHost) {
  const relay = createRelay(port, clientsFile, relayHost);
  const server = new McpServer({ name: "artifice-connect", version: "1.0.0" });

  // Register tools — inputSchema is a raw Zod shape object, NOT z.object(...)
  // SDK wraps it internally
  server.registerTool("artifice_cdp",
    { description: "...", inputSchema: { method: z.string(), params: z.record(z.unknown()).optional(), sessionId: z.string().optional() } },
    async (args) => { ... }
  );
  server.registerTool("artifice_status",
    { description: "...", inputSchema: {} },
    async () => { ... }
  );
  // artifice_pair / artifice_redeem: omitted from MCP adapter (see Open questions — prompt injection risk)

  return { server, relay };
}
```

Key difference from plugin: `params` is a native object (Zod `record`), not a JSON string. No `JSON.parse` needed.

Return format for each tool: `{ content: [{ type: "text", text: JSON.stringify(result) }] }`. On error: `{ content: [{ type: "text", text: JSON.stringify({ error: msg }) }], isError: true }`.

**Critical:** all relay logging must go to **stderr**, not stdout. MCP stdio transport uses stdout for JSON-RPC frames — any `console.log` to stdout corrupts the protocol stream. Either pass a logger to `createRelay` or patch relay logs to `console.error` before PR B.

Exports: `createMcpServer`

### `bin/mcp-server.js` (new)
Process entry point. Reads config from env, starts relay + MCP server, handles shutdown.

```js
#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createMcpServer } from "../src/mcp.js";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const port = parseInt(process.env.ARTIFICE_PORT || "18792");
const host = process.env.ARTIFICE_HOST || "127.0.0.1";
// Default: clients.json sits at project root (one level up from bin/)
const clientsFile = process.env.ARTIFICE_CLIENTS_FILE || join(__dirname, "..", "clients.json");

const { server, relay } = createMcpServer(port, clientsFile, host);

// Surface port binding failure before connecting MCP — relay's wss error handler only logs
// Add a startup health check here: wait for wss "listening" event or catch EADDRINUSE

const transport = new StdioServerTransport();
await server.connect(transport);

process.on("SIGTERM", () => { relay.close(); process.exit(0); });
process.on("SIGINT",  () => { relay.close(); process.exit(0); });
```

### `index.js` (updated)
Re-exports the OpenClaw plugin adapter for backward compat. Unchanged behavior.

```js
export { default } from "./src/plugin.js";
export { CDP_ALLOWED, createRelay } from "./src/relay.js";
```

## Dependencies

Add to `package.json`:
```json
"@modelcontextprotocol/sdk": "1.12.0",
"zod": "3.23.8"
```

Pin exact versions — MCP SDK has churned the tool registration surface across minor versions. Verify `McpServer.registerTool` signature against installed `dist/` after `npm install`. Bump deliberately, not via caret.

Add `bin` field:
```json
"bin": { "artifice-mcp": "bin/mcp-server.js" }
```

## Claude Code configuration

Do NOT commit a live `.mcp.json` to the repo — Claude Code auto-spawns servers from `.mcp.json` on project open, making it a supply-chain surface. Ship a `.mcp.json.example` instead.

Preferred install (user-scoped, writes to `~/.claude.json`):
```
claude mcp add artifice node /abs/path/to/artifice-connect-plugin/bin/mcp-server.js
```

Or copy `.mcp.json.example` to `.mcp.json` locally (gitignored):
```json
{
  "mcpServers": {
    "artifice": {
      "command": "node",
      "args": ["/abs/path/to/artifice-connect-plugin/bin/mcp-server.js"],
      "env": {
        "ARTIFICE_PORT": "18792",
        "ARTIFICE_HOST": "127.0.0.1"
      }
    }
  }
}
```

`ARTIFICE_HOST` defaults to `127.0.0.1`. Do not set it to `0.0.0.0` or any non-loopback address — the relay has no transport-level auth before the WebSocket handshake and no TLS.

Note: `claude_desktop_config.json` is Claude Desktop — not Claude Code. Do not use.

### Config schema difference vs OpenClaw

OpenClaw validates `openclaw.plugin.json` against its `configSchema` before the plugin sees any config, stripping unknown keys. The MCP adapter has no equivalent — all configuration is via environment variables read directly by `bin/mcp-server.js` with no validation layer. If `ARTIFICE_PORT` is set to a non-integer or `ARTIFICE_HOST` to an invalid bind address, the process will fail at relay startup with a raw Node.js error rather than a friendly schema violation message. This is acceptable for operator-controlled env, but document it for anyone configuring the server.

## Implementation plan

**PR A — Relay extraction (pure refactor)**
- Create `src/relay.js` by moving relay code out of `index.js`
- Create `src/plugin.js` by moving `register()` + `relayInstances` out of `index.js`
- Update `index.js` to re-export from both
- All existing tests must still pass — zero behavior change
- Only move constants that already exist in `index.js` — do not invent new ones

**PR B — MCP adapter**
- Add `@modelcontextprotocol/sdk` and `zod` dependencies (pin exact versions)
- **Gate 1 — stderr**: inject logger into `createRelay` so all relay output goes to stderr. Zero stdout writes is a PR B hard requirement — any stdout from the relay corrupts the MCP JSON-RPC framing silently.
- **Gate 2 — EADDRINUSE**: `bin/mcp-server.js` must `await` the wss `listening` event before `server.connect(transport)`. On EADDRINUSE: log to stderr, `process.exit(1)`. Without this, the process looks healthy but all tools return "No client browser connected" with no root cause.
- Write `src/mcp.js` (verify `McpServer.registerTool` signature against installed SDK `dist/`)
- Write `bin/mcp-server.js`
- Add `.mcp.json.example` (do NOT add `.mcp.json` — see configuration section)
- Manual test: pre-seed `clients.json` with a token minted via OpenClaw (pairing not available over MCP), start `node bin/mcp-server.js`, configure via `claude mcp add`, connect extension, call `artifice_status`

## Threat model

This section is deliberately direct: the MCP adapter gives an AI agent full interactive control over a real browser session. The operator chooses to grant this. These are accepted capabilities for v1 single-tenant, not bugs.

**Agent has full read/exec access to the driven browser session.** The allowlist includes:
- `Runtime.evaluate` — runs arbitrary JS in the page, can call `fetch()` to any network destination
- `DOM.setFileInputFiles` — sets arbitrary local file paths into file inputs
- `Page.navigate`, `Page.getResourceContent` — navigate anywhere, read cached resources including auth tokens and API responses

Together these can be used to read local files and exfiltrate them to the network from within the browser context. This is not a relay vulnerability — it is the consequence of giving an AI agent browser control. The operator is responsible for what the agent does with that access.

**Mitigation for v1 single-tenant:** the relay runs on 127.0.0.1 only, the browser extension requires a pre-minted token, and `artifice_pair`/`artifice_redeem` are not exposed over MCP (agent can't mint new tokens autonomously).

**Mitigation for multi-client:** audit the allowlist before expanding access. `DOM.setFileInputFiles` and `Page.getResourceContent` are candidates for removal or additional gating.

## Open questions

- **Extension has no independent CDP allowlist**: The relay enforces `CDP_ALLOWED` before forwarding commands. The extension forwards whatever the relay sends to `chrome.debugger.sendCommand` without its own check. For v1 single-tenant loopback this is fine — the relay is the sole guard. Before multi-tenant or public relay, the extension should enforce `CDP_ALLOWED` independently so a compromised relay cannot bypass the allowlist.

- **Multi-tenant tab poisoning**: Relay trusts all `forwardCDPEvent` messages from the authenticated extension. Low risk single-tenant. Becomes real when multiple bots share a relay. Fix before multi-client.

- **CDP allowlist for research use cases**: Current set covers automation. Research/scraping use cases may need `Network.*` methods. Audit before adding — consult threat model above when deciding what to allow.

- **Per-token rate limiting**: Acceptable single-client. Required before multi-client — token theft + expensive allowlisted calls before revocation lands.

- **`Runtime.enable` concurrent handling**: Safe because OpenClaw executes tools sequentially. MCP may allow parallel tool calls — audit before launch. The relay does not serialize CDP commands. Mutex is over-engineering for v1.

- **`ARTIFICE_CLIENTS_FILE` misconfiguration**: trusted config path. A wrong value causes data loss (saveClients overwrites it). No code validation — operator responsibility. Document in ops runbook.
