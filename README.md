# Artífice Connect Plugin

OpenClaw plugin that runs a WebSocket relay for an Artífice Connect browser extension and lets OpenClaw bots send CDP (Chrome DevTools Protocol) commands to the connected browser.

## What it does

Once an authorized client browser is connected, a bot can navigate pages, click elements, fill forms, take screenshots, and run JavaScript through CDP.

## Tools registered

| Tool | Description |
|------|-------------|
| `artifice_pair` | Generate a 6-digit pairing code for an operator to redeem inside OpenClaw |
| `artifice_redeem` | Redeem a pairing code in OpenClaw and return a persistent `art_...` connection token |
| `artifice_status` | Check whether a browser is connected and list tracked tabs/session IDs |
| `artifice_cdp` | Send a CDP command to the connected browser |

## Pairing and connection flow

There is no HTTP or WebSocket redeem endpoint in the relay, and the browser extension does not redeem pairing codes by itself.

1. A bot/operator calls `artifice_pair` with a client name and receives a 6-digit code with a 5-minute TTL.
2. The operator invokes `artifice_redeem` in OpenClaw with that code.
3. OpenClaw returns a persistent bearer token shaped like `art_<hex>`.
4. The raw `art_...` token is manually entered into the browser extension/options.
5. The extension connects to the relay using the token.
6. Bots can then use `artifice_status` and `artifice_cdp`.

Browser WebSocket clients authenticate with the token query parameter because browser WebSocket APIs cannot set custom headers:

```text
ws://<host>:18792/?token=<art_...>
```

Non-browser clients may authenticate with the `x-artifice-relay-token: <art_...>` header where applicable.

## Setup

1. Install dependencies in this plugin directory:

   ```bash
   npm install
   ```

2. Install/link the plugin where OpenClaw can load it. A typical local path is:

   ```text
   ~/.openclaw-vec/plugins/artifice-connect-plugin
   ```

   If you clone elsewhere, use the actual absolute or OpenClaw-relative path in the plugin configuration.

3. Add/load the plugin in OpenClaw with the plugin path. Example configuration:

   ```json
   {
     "plugins": [
       {
         "path": "~/.openclaw-vec/plugins/artifice-connect-plugin",
         "config": { "relayPort": 18792 }
       }
     ]
   }
   ```

4. Restart OpenClaw or reload plugins so `index.js` is registered and the WebSocket relay starts.

5. Pair an operator/browser using the flow above, then configure the extension with the relay URL/token, for example:

   ```text
   ws://127.0.0.1:18792/?token=art_...
   ```

## Security notes

- The relay exposes CDP-level browser control. A connected bot can navigate pages, click, type, evaluate JavaScript, and capture screenshots. Treat access as equivalent to controlling that browser profile.
- Keep the relay private. Prefer binding to `127.0.0.1` or otherwise limiting exposure when your deployment supports it. If it must be reachable remotely, put it behind a firewall, VPN, or authenticated reverse proxy/TLS boundary.
- The relay port defaults to `18792` and is configurable with `relayPort`. Do not expose it directly to the public Internet.
- Tokens are long-lived bearer credentials. Client records are stored in `clients.json`; tokens should be stored hashed there by implementations that persist client state, but the raw `art_...` token is shown once during redeem and must be protected.
- Revoke or rotate access by removing the client entry from `clients.json` and issuing a new token through a fresh pairing/redeem flow.

## Operational behavior

- Only one browser client is active at a time. A new valid WebSocket connection replaces the previous active connection.
- `artifice_status` returns `connected: false`, a message, and `registeredClients` when no browser is connected.
- When connected, `artifice_status` returns the active `clientId`, `clientName`, `registeredClients`, and a `tabs` array. Each tab entry includes a `sessionId`, plus title/url when reported by the extension.
- Use the `sessionId` from `artifice_status.tabs` to target a specific tab.
- If `sessionId` is omitted, `artifice_cdp` targets the first tracked tab when one is available.
- If there is no connected client, `artifice_cdp` returns an error such as `No client browser connected.`
- If no tab has been tracked yet and `sessionId` is omitted, the CDP command is forwarded without a session ID; commands that require a target/session may fail in the browser/extension.

## CDP examples

Navigate the first tracked tab:

```json
{
  "method": "Page.navigate",
  "params": { "url": "https://example.com" }
}
```

Navigate a specific tab:

```json
{
  "method": "Page.navigate",
  "params": { "url": "https://example.com" },
  "sessionId": "<sessionId-from-artifice_status>"
}
```

Capture a screenshot from a specific tab:

```json
{
  "method": "Page.captureScreenshot",
  "params": { "format": "png", "fromSurface": true },
  "sessionId": "<sessionId-from-artifice_status>"
}
```

Evaluate JavaScript in a specific tab:

```json
{
  "method": "Runtime.evaluate",
  "params": { "expression": "document.title", "returnByValue": true },
  "sessionId": "<sessionId-from-artifice_status>"
}
```

## Architecture

```text
OpenClaw bot/operator
    │ artifice_pair / artifice_redeem / artifice_status / artifice_cdp
    ▼
artifice-connect-plugin (this repo)
    │ WebSocket :18792 with token auth
    ▼
artifice-connect-extension (browser)
    │ Chrome DevTools Protocol
    ▼
Client browser tabs
```
