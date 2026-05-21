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

`.mcp.json` in project root (Claude Code reads this for project-scoped MCP servers):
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

Alternatively: `claude mcp add artifice node /abs/path/bin/mcp-server.js` (user-scoped, writes to `~/.claude.json`).

Note: `claude_desktop_config.json` is Claude Desktop — not Claude Code. Do not use.

## Implementation plan

**PR A — Relay extraction (pure refactor)**
- Create `src/relay.js` by moving relay code out of `index.js`
- Create `src/plugin.js` by moving `register()` + `relayInstances` out of `index.js`
- Update `index.js` to re-export from both
- All existing tests must still pass — zero behavior change
- Only move constants that already exist in `index.js` — do not invent new ones

**PR B — MCP adapter**
- Add `@modelcontextprotocol/sdk` and `zod` dependencies (pin versions)
- Route relay `console.log` → stderr before anything else
- Write `src/mcp.js` (verify `McpServer.registerTool` signature against installed SDK `dist/`)
- Write `bin/mcp-server.js` with startup port-binding health check
- Add `.mcp.json` to repo root
- Manual test: pre-seed `clients.json` with a token minted via OpenClaw (pairing is not available over MCP), start `node bin/mcp-server.js`, configure in Claude Code, connect extension, call `artifice_status`

## Open questions

- **`artifice_pair`/`artifice_redeem` in MCP** (DECIDE BEFORE PR B SHIPS): Web page content reaches the model in Claude Code — prompt injection via a page could call `artifice_redeem` and mint auth credentials. Options: (a) gate both tools behind `ARTIFICE_ALLOW_PAIRING=1` env flag, default off; (b) omit them from the MCP adapter entirely, keep pairing OpenClaw-only. Recommended: option (b) — simpler and closes the hole without a footgun env flag.

- **Multi-tenant tab poisoning (DA finding #2)**: Relay trusts all `forwardCDPEvent` messages from the authenticated extension. Low risk single-tenant. Becomes real when multiple bots share a relay. Fix before multi-client.

- **CDP allowlist adequacy**: Current set covers automation (navigate, evaluate, screenshot, DOM query). Agentic research use cases may need `Network.*` or `Target.getTargets`/`Target.attachToTarget`. Audit before launch — don't ship with missing methods and let bots fail silently.

- **Per-token rate limiting on `sendCdpCommand` (DA finding #7)**: Acceptable single-client. Required before multi-client — token theft + expensive allowlisted calls before revocation lands.

- **`Runtime.enable` concurrent handling (DA finding #13)**: Safe because OpenClaw executes tools sequentially. MCP parallel tool calls break this assumption — audit before launch. The relay does not serialize CDP commands; document that explicitly. Mutex is over-engineering for v1.
