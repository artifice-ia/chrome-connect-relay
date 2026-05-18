# Artífice Connect Plugin

OpenClaw plugin — WebSocket relay that exposes a connected client browser to any OpenClaw bot via CDP (Chrome DevTools Protocol).

## What it does

Pairs with the Artífice Connect browser extension. Once a client browser is connected, the bot can automate it: navigate pages, fill forms, click elements, take screenshots, run JavaScript.

## Tools registered

| Tool | Description |
|------|-------------|
| `artifice_cdp` | Send any CDP command to the connected browser |
| `artifice_status` | Check connection state and open tabs |
| `artifice_pair` | Generate a 6-digit pairing code (5 min TTL) |
| `artifice_redeem` | Redeem a pairing code → return auth token |

## How pairing works

1. Bot calls `artifice_pair` with a client name → gets a 6-digit code
2. Send the code to the client (via WhatsApp, chat, etc.)
3. Client enters the code in the browser extension
4. Extension calls `artifice_redeem` → receives a persistent `art_<hex>` token
5. Extension connects to the WebSocket relay using the token
6. Bot can now control the browser via `artifice_cdp`

## Setup

Install as an OpenClaw plugin. The relay binds on port `18792` by default (configurable via `relayPort` in plugin config).

```json
{
  "plugins": [
    { "path": "./plugins/artifice-connect-plugin", "config": { "relayPort": 18792 } }
  ]
}
```

## Architecture

```
OpenClaw bot
    │ artifice_cdp / artifice_pair
    ▼
artifice-connect-plugin (this repo)
    │ WebSocket :18792
    ▼
artifice-connect-extension (browser)
    │ Chrome DevTools Protocol
    ▼
Client browser tabs
```

Only one browser connection is active at a time. New connections replace the previous one.
