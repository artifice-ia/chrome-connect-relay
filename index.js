/**
 * Artífice Plugin — Remote browser relay for OpenClaw
 *
 * Provides:
 * 1. WebSocket server on port 18792 for client extension connections
 * 2. Client token auth (matching x-artifice-relay-token header)
 * 3. CDP command relay (agent tool → client extension)
 * 4. Pairing code generation
 * 5. Client connection state tracking
 *
 * Protocol: matches the OpenClaw Browser Relay extension protocol
 * - Extension sends: { method: "forwardCDPEvent", params: { ... } }
 * - Server sends: { id: N, method: "forwardCDPCommand", params: { method, params, sessionId } }
 * - Ping/pong keepalive
 */

const { WebSocketServer } = require("ws");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");

const RELAY_PORT = 18792;
const CLIENTS_FILE = path.join(__dirname, "clients.json");
const PAIRING_CODE_TTL_MS = 5 * 60 * 1000; // 5 minutes

// ---- State ----
let wss = null;
let clients = loadClients();
let activeConnection = null; // { ws, clientId, tabs: Map }
let pendingCdpRequests = new Map(); // id → { resolve, reject, timer }
let nextCdpId = 1;
let pairingCodes = new Map(); // code → { clientId, expiresAt }

// ---- Client persistence ----
function loadClients() {
  try {
    return JSON.parse(fs.readFileSync(CLIENTS_FILE, "utf8"));
  } catch {
    return {};
  }
}

function saveClients() {
  fs.writeFileSync(CLIENTS_FILE, JSON.stringify(clients, null, 2));
}

// ---- Token management ----
function generateToken() {
  return "art_" + crypto.randomBytes(24).toString("hex");
}

function generatePairingCode() {
  const code = String(Math.floor(100000 + Math.random() * 900000));
  return code;
}

// ---- WebSocket relay server ----
function startRelay(gateway) {
  wss = new WebSocketServer({ port: RELAY_PORT, host: "0.0.0.0" });
  gateway.log?.info?.(`[artifice] Relay server listening on port ${RELAY_PORT}`);

  wss.on("connection", (ws, req) => {
    // Auth: check x-artifice-relay-token header
    const token = req.headers["x-artifice-relay-token"];
    const clientId = validateToken(token);

    if (!clientId) {
      gateway.log?.warn?.("[artifice] Connection rejected: invalid token");
      ws.close(4001, "Invalid token");
      return;
    }

    gateway.log?.info?.(`[artifice] Client connected: ${clientId}`);

    // Only one active connection at a time (MVP)
    if (activeConnection) {
      gateway.log?.warn?.(
        `[artifice] Replacing existing connection from ${activeConnection.clientId}`
      );
      try {
        activeConnection.ws.close(4002, "Replaced by new connection");
      } catch {}
    }

    activeConnection = { ws, clientId, tabs: new Map() };
    clients[clientId].lastConnected = new Date().toISOString();
    clients[clientId].connected = true;
    saveClients();

    // Ping keepalive
    const pingInterval = setInterval(() => {
      if (ws.readyState === ws.OPEN) {
        try {
          ws.send(JSON.stringify({ method: "ping" }));
        } catch {}
      }
    }, 30000);

    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(String(data));
        handleExtensionMessage(msg, clientId, gateway);
      } catch (err) {
        gateway.log?.warn?.(`[artifice] Bad message from ${clientId}: ${err.message}`);
      }
    });

    ws.on("close", () => {
      gateway.log?.info?.(`[artifice] Client disconnected: ${clientId}`);
      clearInterval(pingInterval);
      if (activeConnection?.clientId === clientId) {
        activeConnection = null;
      }
      clients[clientId].connected = false;
      saveClients();
    });

    ws.on("error", (err) => {
      gateway.log?.warn?.(`[artifice] WS error for ${clientId}: ${err.message}`);
    });
  });
}

function validateToken(token) {
  if (!token) return null;
  for (const [clientId, client] of Object.entries(clients)) {
    if (client.token === token) return clientId;
  }
  return null;
}

// ---- Extension message handling ----
function handleExtensionMessage(msg, clientId, gateway) {
  // Pong response
  if (msg.method === "pong") return;

  // CDP event forwarded from extension (tab attached, detached, etc.)
  if (msg.method === "forwardCDPEvent") {
    const method = msg.params?.method;
    if (method === "Target.attachedToTarget") {
      const sessionId = msg.params?.params?.sessionId;
      const targetInfo = msg.params?.params?.targetInfo;
      if (sessionId && activeConnection) {
        activeConnection.tabs.set(sessionId, targetInfo || {});
      }
      gateway.log?.info?.(
        `[artifice] Tab attached: session=${sessionId} title=${targetInfo?.title || "?"}`
      );
    }
    if (method === "Target.detachedFromTarget") {
      const sessionId = msg.params?.params?.sessionId;
      if (sessionId && activeConnection) {
        activeConnection.tabs.delete(sessionId);
      }
      gateway.log?.info?.(`[artifice] Tab detached: session=${sessionId}`);
    }
    return;
  }

  // CDP command response (result of a forwardCDPCommand we sent)
  if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
    const pending = pendingCdpRequests.get(msg.id);
    if (pending) {
      pendingCdpRequests.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        pending.reject(new Error(String(msg.error)));
      } else {
        pending.resolve(msg.result);
      }
    }
    return;
  }
}

// ---- CDP command sending (agent → extension) ----
function sendCdpCommand(method, params, sessionId, timeoutMs = 30000) {
  return new Promise((resolve, reject) => {
    if (!activeConnection || activeConnection.ws.readyState !== 1) {
      reject(new Error("No client browser connected"));
      return;
    }

    const id = nextCdpId++;
    const timer = setTimeout(() => {
      pendingCdpRequests.delete(id);
      reject(new Error(`CDP command timed out: ${method}`));
    }, timeoutMs);

    pendingCdpRequests.set(id, { resolve, reject, timer });

    activeConnection.ws.send(
      JSON.stringify({
        id,
        method: "forwardCDPCommand",
        params: { method, params, sessionId },
      })
    );
  });
}

// ---- Pairing ----
function createPairingCode(clientName) {
  const code = generatePairingCode();
  const clientId = `client_${crypto.randomBytes(8).toString("hex")}`;
  const token = generateToken();

  pairingCodes.set(code, {
    clientId,
    clientName: clientName || "unnamed",
    token,
    expiresAt: Date.now() + PAIRING_CODE_TTL_MS,
  });

  // Clean expired codes
  for (const [c, info] of pairingCodes.entries()) {
    if (Date.now() > info.expiresAt) pairingCodes.delete(c);
  }

  return { code, expiresAt: new Date(Date.now() + PAIRING_CODE_TTL_MS).toISOString() };
}

function redeemPairingCode(code) {
  const info = pairingCodes.get(code);
  if (!info) return { error: "Invalid pairing code" };
  if (Date.now() > info.expiresAt) {
    pairingCodes.delete(code);
    return { error: "Pairing code expired" };
  }

  // Register the client
  clients[info.clientId] = {
    name: info.clientName,
    token: info.token,
    createdAt: new Date().toISOString(),
    connected: false,
    lastConnected: null,
  };
  saveClients();
  pairingCodes.delete(code);

  return { clientId: info.clientId, token: info.token };
}

// ---- Plugin lifecycle ----
function stopRelay() {
  if (wss) {
    wss.close();
    wss = null;
  }
  if (activeConnection) {
    try {
      activeConnection.ws.close();
    } catch {}
    activeConnection = null;
  }
}

// ---- OpenClaw Plugin API ----
module.exports = function artificePlugin(gateway) {
  startRelay(gateway);

  // Register tools
  gateway.registerTool?.("artifice_cdp", {
    description:
      "Send a CDP (Chrome DevTools Protocol) command to the connected client browser. Use this to control the client's browser — click, type, navigate, screenshot, fill forms.",
    parameters: {
      type: "object",
      properties: {
        method: {
          type: "string",
          description: "CDP method name, e.g. 'Page.navigate', 'Runtime.evaluate', 'Page.captureScreenshot'",
        },
        params: {
          type: "object",
          description: "CDP method parameters",
        },
        sessionId: {
          type: "string",
          description: "Target session ID (from tab attachment). Omit for the first/only attached tab.",
        },
      },
      required: ["method"],
    },
    handler: async ({ method, params, sessionId }) => {
      if (!activeConnection) {
        return { error: "No client browser connected. Ask the client to open the Artífice extension." };
      }

      // Use first attached tab if no sessionId specified
      if (!sessionId && activeConnection.tabs.size > 0) {
        sessionId = activeConnection.tabs.keys().next().value;
      }

      try {
        const result = await sendCdpCommand(method, params, sessionId);
        return { result };
      } catch (err) {
        return { error: err.message };
      }
    },
  });

  gateway.registerTool?.("artifice_status", {
    description:
      "Check Artífice connection status — is a client browser connected? Which tabs are shared?",
    parameters: { type: "object", properties: {} },
    handler: async () => {
      if (!activeConnection) {
        return {
          connected: false,
          message: "No client browser connected.",
          registeredClients: Object.keys(clients).length,
        };
      }

      const tabList = [];
      for (const [sessionId, info] of activeConnection.tabs.entries()) {
        tabList.push({ sessionId, title: info.title, url: info.url });
      }

      return {
        connected: true,
        clientId: activeConnection.clientId,
        clientName: clients[activeConnection.clientId]?.name || "unknown",
        tabs: tabList,
        registeredClients: Object.keys(clients).length,
      };
    },
  });

  gateway.registerTool?.("artifice_pair", {
    description:
      "Generate a pairing code for a new Artífice client. Send this code to the client via WhatsApp. They enter it in the Artífice app to connect.",
    parameters: {
      type: "object",
      properties: {
        clientName: {
          type: "string",
          description: "Name for this client (e.g. 'Juan - Gasolinera Norte')",
        },
      },
      required: ["clientName"],
    },
    handler: async ({ clientName }) => {
      const { code, expiresAt } = createPairingCode(clientName);
      return {
        code,
        expiresAt,
        message: `Pairing code: ${code}. Send this to the client. Valid for 5 minutes.`,
      };
    },
  });

  gateway.registerTool?.("artifice_redeem", {
    description: "Redeem a pairing code entered by a client. Returns their connection token.",
    parameters: {
      type: "object",
      properties: {
        code: { type: "string", description: "6-digit pairing code" },
      },
      required: ["code"],
    },
    handler: async ({ code }) => {
      return redeemPairingCode(code);
    },
  });

  // Cleanup on shutdown
  gateway.on?.("shutdown", () => {
    stopRelay();
  });

  return {
    name: "artifice",
    cleanup: stopRelay,
  };
};
