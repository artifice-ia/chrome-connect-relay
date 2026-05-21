# Claude Code Adapter — Design Sketch

## What

Add a second adapter so Claude Code (MCP tool) can drive the relay alongside the existing OpenClaw plugin. A bot running in a Claude Code session would call the same `artifice_cdp` / `artifice_status` / `artifice_pair` / `artifice_redeem` tools, routed through an MCP server instead of an OpenClaw plugin.

## Current architecture

```
OpenClaw bot
    │ artifice_pair / artifice_redeem / artifice_status / artifice_cdp
    ▼
artifice-connect-plugin (index.js)
    │ WebSocket :18792 with token auth
    ▼
artifice-connect-extension (browser)
    │ CDP
    ▼
Client browser tabs
```

## Target architecture

```
OpenClaw bot ──────────────────────────────┐
                                            ▼
Claude Code (MCP) ──── MCP server ──── relay core (createRelay)
                                            │ WebSocket :18792
                                            ▼
                                    artifice-connect-extension
                                            │ CDP
                                            ▼
                                    Client browser tabs
```

The relay core (`createRelay`) is already extracted as a pure factory. Both adapters call into it; neither owns the WS server.

## Process boundary — DECISION REQUIRED

The two adapters can be deployed in two ways:

**Option A: Same process (recommended for v1)**
The MCP server runs as a long-lived standalone process. The OpenClaw plugin is removed or disabled. All tool calls go through the MCP server. The relay instance is owned by the MCP server; OpenClaw connects to it via MCP tools instead of a plugin. One process, one relay, no port collision, no clients.json race.

**Option B: Separate processes**
OpenClaw plugin and MCP server run independently. They would both attempt to bind `:18792` — the second one fails with `EADDRINUSE`. They would also both read/write `clients.json` concurrently — no cross-process locking, potential corruption. This option requires either separate ports (each adapter binds a different port, extension connects to both) or an inter-process relay proxy. Not recommended without additional infrastructure.

**Decision:** Settle Option A vs B before implementation. Option A (MCP server as sole relay owner, OpenClaw plugin deprecated) is the simplest path and avoids all cross-process coordination issues. If OpenClaw must remain alongside MCP, Option B requires a named-pipe or HTTP inter-process relay or separate ports — document that explicitly.

## Planned split

- `src/relay.js` — `createRelay` factory (current `index.js` minus plugin entry point)
- `src/plugin.js` — OpenClaw plugin adapter (current `register()` export)
- `src/mcp.js` — MCP server adapter (new)
- `index.js` — re-exports both for backward compat

## MCP server shape

Expose the same four tools (`artifice_pair`, `artifice_redeem`, `artifice_status`, `artifice_cdp`) as MCP tools using the `@modelcontextprotocol/sdk` server API. Config via env vars or a config file — relay port, host, clients file path.

## Open questions

- **Token issuance trust model**: `artifice_redeem` is currently bot-callable — an AI agent can mint and distribute auth tokens autonomously. With Claude Code in the picture, is that still acceptable? Or should `pair`/`redeem` be operator-only out-of-band? Decide before shipping the MCP adapter. Prompt injection via web page content could trigger a redeem call.

- **Multi-tenant tab poisoning (DA finding #2)**: Currently the relay trusts all `forwardCDPEvent` messages from the authenticated extension — a client can send forged `Target.attachedToTarget` events with fake sessionIds. Low risk when there's one bot, but once Claude Code and OpenClaw can both connect to the same relay, a compromised extension can poison tab state for both adapters. Fix: validate sessionIds against known CDP sessions, or scope tab maps per caller.

- **Shared relay vs. separate instances**: Should Claude Code and OpenClaw share the same relay port (same `createRelay` instance) or run separate instances on different ports? Shared is simpler; separate gives isolation but requires the extension to connect to two sockets.

- **`activeConnection` is singleton**: Only one browser client at a time. If Claude Code and OpenClaw are both active, they fight over the one connected extension. May need per-caller connection slots or a connection broker.

- **CDP allowlist adequacy for Claude Code use cases**: The current allowlist was designed for OpenClaw's automation tasks. Claude Code agentic use cases (e.g., scraping, research) may need additional methods. Audit before launch.

- **Per-token rate limiting on `sendCdpCommand` (DA finding #7)**: Skipped for single-client deployment — the only entity that can call `artifice_cdp` already has full CDP access via valid token. Becomes a real gap in multi-client: a token theft scenario allows unlimited expensive allowlisted calls (`Page.printToPDF`, `Page.captureSnapshot`) before revocation lands. Implement per-token rate limiting on `sendCdpCommand` before going multi-client.

- **`Runtime.enable` concurrent handling (DA finding #13)**: `onRelayMessage` is called as `void onRelayMessage(...)` (fire-and-forget) in the extension. Two rapid `Runtime.enable` messages can enter `handleForwardCdpCommand` concurrently and interfere — the disable/sleep/enable cycle in one call can race with the same cycle in the other on the same debugger target. Safe in practice because OpenClaw executes tool calls sequentially, so two `Runtime.enable` in the same 50ms window cannot happen from a single bot. This assumption breaks if the MCP adapter allows parallel tool calls. Audit before launch — may need a per-debugger mutex for the `Runtime.enable` special case.
