# Claude Code Adapter — Design

## What

A standalone MCP server process that exposes the same four tools (`artifice_pair`, `artifice_redeem`, `artifice_status`, `artifice_cdp`) so Claude Code can drive the relay. The relay itself is unchanged — we're adding a second adapter layer on top of it.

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
bin/mcp-server.js          ← standalone process entry point
    │ imports + starts
    ▼
src/mcp.js                 ← MCP Server, tool handlers, lifecycle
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
    │ calls (same relay)
    ▼
src/relay.js
```

## File split

### `src/relay.js` (extracted from `index.js`)
Contains everything that has nothing to do with adapters:
- Constants: `RELAY_PORT`, `CLIENTS_FILE`, `PAIRING_CODE_TTL_MS`, `TOKEN_TTL_MS`, `PROTOCOL_VERSION`
- Helpers: `loadClients`, `saveClients`, `generateToken`, `hashToken`
- `CDP_ALLOWED` set
- `createRelay(port, clientsFile, relayHost)` factory — returns `{ sendCdpCommand, createPairingCode, redeemPairingCode, getStatus, close }`
- `relayInstances` Map (per-port singleton guard, only needed if multiple callers in same process)

Exports: `createRelay`, `CDP_ALLOWED`

### `src/plugin.js` (extracted from `index.js`)
The OpenClaw adapter. Imports from `src/relay.js` instead of defining relay inline.

```js
import { createRelay } from "./relay.js";
const relayInstances = new Map();

export default function register(api, config = {}) {
  // same as current register() in index.js
  // creates/gets relay, calls api.registerTool() for each tool
}
```

Exports: default `register`

### `src/mcp.js` (new)
The MCP adapter. Owns the relay instance for its process lifetime.

Structure:
```js
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { createRelay } from "./relay.js";

export function createMcpServer(port, clientsFile, relayHost) {
  const relay = createRelay(port, clientsFile, relayHost);
  const server = new Server({ name: "artifice-connect", version: "1.0.0" }, { capabilities: { tools: {} } });

  // Register tools — Zod schemas, same logic as plugin but object params (no JSON.parse)
  server.tool("artifice_cdp", { method: z.string(), params: z.record(z.unknown()).optional(), sessionId: z.string().optional() }, async (args) => { ... });
  server.tool("artifice_status", {}, async () => { ... });
  server.tool("artifice_pair", { clientName: z.string() }, async (args) => { ... });
  server.tool("artifice_redeem", { code: z.string() }, async (args) => { ... });

  return { server, relay };
}
```

Key difference from plugin: `params` is a native object (Zod `record`), not a JSON string. No `JSON.parse` needed.

Return format for each tool: `{ content: [{ type: "text", text: JSON.stringify(result) }] }`. On error: `{ content: [{ type: "text", text: JSON.stringify({ error: msg }) }], isError: true }`.

Exports: `createMcpServer`

### `bin/mcp-server.js` (new)
Process entry point. Reads config from env, starts relay + MCP server, handles shutdown.

```js
#!/usr/bin/env node
import { createMcpServer } from "../src/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

const port = parseInt(process.env.ARTIFICE_PORT || "18792");
const host = process.env.ARTIFICE_HOST || "127.0.0.1";
const clientsFile = process.env.ARTIFICE_CLIENTS_FILE || /* default clients.json path */;

const { server, relay } = createMcpServer(port, clientsFile, host);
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
"@modelcontextprotocol/sdk": "^1.x"
```

Add `bin` field:
```json
"bin": { "artifice-mcp": "bin/mcp-server.js" }
```

## Claude Code configuration

In the project's `.mcp.json` (or `claude_desktop_config.json` — confirm which Claude Code reads):
```json
{
  "mcpServers": {
    "artifice": {
      "command": "node",
      "args": ["/path/to/artifice-connect-plugin/bin/mcp-server.js"],
      "env": {
        "ARTIFICE_PORT": "18792",
        "ARTIFICE_HOST": "127.0.0.1"
      }
    }
  }
}
```

## Implementation plan

**PR A — Relay extraction (pure refactor)**
- Create `src/relay.js` by moving relay code out of `index.js`
- Create `src/plugin.js` by moving `register()` out of `index.js`
- Update `index.js` to re-export from both
- All existing tests must still pass — zero behavior change
- Safe to merge without manual testing

**PR B — MCP adapter**
- Add `@modelcontextprotocol/sdk` dependency
- Write `src/mcp.js`
- Write `bin/mcp-server.js`
- Manual test: `node bin/mcp-server.js`, configure in Claude Code, pair + connect extension, call `artifice_status`

## Unknowns to verify before PR B

- **MCP SDK exact API**: `server.tool()` signature and whether it uses Zod directly or a wrapped schema format. Verify from SDK source before writing `src/mcp.js`.
- **Claude Code MCP config location**: confirm whether it reads `.mcp.json` in project root, `~/.claude.json`, or a directive in `CLAUDE.md`. Affects the setup instructions.

## Open questions

- **Token issuance trust model**: `artifice_redeem` is bot-callable — AI can mint and distribute auth tokens autonomously. With Claude Code in the picture, prompt injection via web page content could trigger a redeem call. Decide before shipping whether `pair`/`redeem` should be operator-only.

- **Multi-tenant tab poisoning (DA finding #2)**: Relay trusts all `forwardCDPEvent` messages from the authenticated extension. Low risk single-tenant. Becomes real when multiple bots share a relay. Fix before multi-client.

- **`activeConnection` is singleton**: Only one browser client at a time. If Claude Code and OpenClaw sessions need to coexist, this requires per-caller connection slots or a connection broker.

- **CDP allowlist adequacy**: Designed for OpenClaw automation. Claude Code agentic use cases (scraping, research) may need additional methods. Audit before launch.

- **Per-token rate limiting on `sendCdpCommand` (DA finding #7)**: Acceptable single-client. Required before multi-client — token theft + expensive allowlisted calls before revocation lands.

- **`Runtime.enable` concurrent handling (DA finding #13)**: Safe because OpenClaw executes tools sequentially. MCP may allow parallel tool calls — audit before launch, may need per-debugger mutex.
