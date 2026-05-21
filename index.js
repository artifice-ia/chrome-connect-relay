/**
 * Artífice Connect Plugin — Remote browser relay for OpenClaw
 */

import { WebSocketServer } from "ws";
import { randomBytes, randomInt, createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const RELAY_PORT = 18792;
const CLIENTS_FILE = join(__dirname, "clients.json");
const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
const TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
const PROTOCOL_VERSION = 1;

// ---- Per-port instance registry ----
const relayInstances = new Map();

// ---- CDP allowlist ----
const CDP_ALLOWED = new Set([
  // Input — all methods
  "Input.cancelDragging", "Input.dispatchDragEvent", "Input.dispatchKeyEvent",
  "Input.dispatchMouseEvent", "Input.dispatchTouchEvent", "Input.emulateTouchFromMouseEvent",
  "Input.imeSetComposition", "Input.insertText", "Input.setIgnoreInputEvents",
  "Input.setInterceptDrags", "Input.synthesizePinchGesture", "Input.synthesizeScrollGesture",
  "Input.synthesizeTapGesture",
  // Runtime — evaluation and object management; excludes terminateExecution and internals
  "Runtime.addBinding", "Runtime.awaitPromise", "Runtime.callFunctionOn",
  "Runtime.compileScript", "Runtime.disable", "Runtime.enable", "Runtime.evaluate",
  "Runtime.getProperties", "Runtime.globalLexicalScopeNames", "Runtime.queryObjects",
  "Runtime.releaseObject", "Runtime.releaseObjectGroup", "Runtime.removeBinding",
  "Runtime.runScript",
  // DOM — read/write/query; excludes setOuterHTML, removeNode, getFileInfo, internals
  "DOM.collectClassNamesFromSubtree", "DOM.describeNode", "DOM.disable", "DOM.enable",
  "DOM.discardSearchResults", "DOM.focus", "DOM.forceShowPopover", "DOM.getAttributes",
  "DOM.getBoxModel", "DOM.getContentQuads", "DOM.getDocument", "DOM.getFlattenedDocument",
  "DOM.getFrameOwner", "DOM.getNodeForLocation", "DOM.getNodesForSubtreeByStyle",
  "DOM.getOuterHTML", "DOM.getSearchResults", "DOM.getTopLayerElements",
  "DOM.hideHighlight", "DOM.highlightNode", "DOM.highlightRect",
  "DOM.performSearch", "DOM.querySelector", "DOM.querySelectorAll",
  "DOM.removeAttribute", "DOM.requestChildNodes", "DOM.requestNode", "DOM.resolveNode",
  "DOM.scrollIntoViewIfNeeded", "DOM.setAttributesAsText", "DOM.setAttributeValue",
  "DOM.setFileInputFiles", "DOM.setNodeValue",
  // Page — navigation, capture, dialogs; excludes close, crash, persistent injection, overrides
  "Page.bringToFront", "Page.captureScreenshot", "Page.captureSnapshot",
  "Page.disable", "Page.enable", "Page.getFrameTree", "Page.getLayoutMetrics",
  "Page.getNavigationHistory", "Page.getResourceContent", "Page.handleJavaScriptDialog",
  "Page.navigate", "Page.navigateToHistoryEntry", "Page.printToPDF",
  "Page.reload", "Page.resetNavigationHistory", "Page.searchInResource",
  "Page.setInterceptFileChooserDialog", "Page.stopLoading",
]);

// ---- Stateless helpers ----
function loadClients(file) {
  try { return JSON.parse(readFileSync(file, "utf8")); }
  catch { return {}; }
}

function saveClients(file, clients) {
  const tmp = file + ".tmp";
  writeFileSync(tmp, JSON.stringify(clients, null, 2));
  renameSync(tmp, file);
}

function generateToken() {
  return "art_" + randomBytes(24).toString("hex");
}

function hashToken(token) {
  return createHash("sha256").update(token).digest("hex");
}

export { CDP_ALLOWED, createRelay };

// ---- Relay factory ----
function createRelay(port, clientsFile, relayHost = "127.0.0.1") {
  let clients = loadClients(clientsFile);
  let activeConnection = null;
  const pendingCdpRequests = new Map();
  let nextCdpId = 1;
  const pairingCodes = new Map();
  const redeemWindow = { count: 0, windowStart: Date.now() };
  const REDEEM_RATE_WINDOW_MS = 60 * 1000;
  const REDEEM_RATE_MAX = 10;

  function save() {
    saveClients(clientsFile, clients);
  }

  function validateToken(token) {
    if (!token) return null;
    const incoming = Buffer.from(hashToken(token), "hex");
    for (const [clientId, client] of Object.entries(clients)) {
      if (!client.tokenHash) continue;
      const stored = Buffer.from(client.tokenHash, "hex");
      if (incoming.length === stored.length && timingSafeEqual(incoming, stored)) {
        if (client.expiresAt && Date.now() >= new Date(client.expiresAt).getTime()) return null;
        return clientId;
      }
    }
    return null;
  }

  function handleExtensionMessage(msg) {
    if (msg.method === "pong") return;

    if (msg.method === "forwardCDPEvent") {
      const method = msg.params?.method;
      if (method === "Target.attachedToTarget") {
        const sessionId = msg.params?.params?.sessionId;
        const targetInfo = msg.params?.params?.targetInfo;
        if (sessionId && activeConnection) activeConnection.tabs.set(sessionId, targetInfo || {});
      }
      if (method === "Target.detachedFromTarget") {
        const sessionId = msg.params?.params?.sessionId;
        if (sessionId && activeConnection) activeConnection.tabs.delete(sessionId);
      }
      return;
    }

    if (typeof msg.id === "number" && (msg.result !== undefined || msg.error !== undefined)) {
      const pending = pendingCdpRequests.get(msg.id);
      if (pending) {
        pendingCdpRequests.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) pending.reject(new Error(JSON.stringify(msg.error)));
        else pending.resolve(msg.result);
      }
      return;
    }
    console.warn(`[artifice] Unhandled extension message shape: ${JSON.stringify(msg).slice(0, 200)}`);
  }

  function sendCdpCommand(method, params, sessionId, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      if (!CDP_ALLOWED.has(method)) {
        reject(new Error(`CDP method not allowed: ${method}`));
        return;
      }
      if (!activeConnection || activeConnection.ws.readyState !== activeConnection.ws.OPEN) {
        reject(new Error("No client browser connected"));
        return;
      }
      const id = nextCdpId++;
      const timer = setTimeout(() => {
        pendingCdpRequests.delete(id);
        reject(new Error(`CDP command timed out: ${method}`));
      }, timeoutMs);
      pendingCdpRequests.set(id, { resolve, reject, timer });
      activeConnection.ws.send(JSON.stringify({
        id, method: "forwardCDPCommand",
        params: { method, params, sessionId },
      }));
    });
  }

  function createPairingCode(clientName) {
    const code = String(randomInt(100000, 999999));
    const clientId = `client_${randomBytes(8).toString("hex")}`;
    const token = generateToken();
    pairingCodes.set(code, { clientId, clientName: clientName || "unnamed", token, expiresAt: Date.now() + PAIRING_CODE_TTL_MS });
    for (const [c, info] of pairingCodes.entries()) {
      if (Date.now() >= info.expiresAt) pairingCodes.delete(c);
    }
    return { code, expiresAt: new Date(Date.now() + PAIRING_CODE_TTL_MS).toISOString() };
  }

  function redeemPairingCode(code) {
    const now = Date.now();
    if (now - redeemWindow.windowStart > REDEEM_RATE_WINDOW_MS) {
      redeemWindow.count = 0;
      redeemWindow.windowStart = now;
    }
    if (redeemWindow.count >= REDEEM_RATE_MAX) return { error: "Too many redeem attempts — try again in a minute" };
    const info = pairingCodes.get(code);
    if (!info) { redeemWindow.count++; return { error: "Invalid pairing code" }; }
    if (now >= info.expiresAt) { pairingCodes.delete(code); redeemWindow.count++; return { error: "Pairing code expired" }; }
    clients[info.clientId] = { name: info.clientName, tokenHash: hashToken(info.token), createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + TOKEN_TTL_MS).toISOString(), connected: false, lastConnected: null };
    save();
    pairingCodes.delete(code);
    return { clientId: info.clientId, token: info.token };
  }

  function getStatus() {
    if (!activeConnection) return { connected: false, message: "No client browser connected.", registeredClients: Object.keys(clients).length };
    const tabs = [];
    for (const [sid, info] of activeConnection.tabs.entries()) tabs.push({ sessionId: sid, title: info.title, url: info.url });
    return { connected: true, clientId: activeConnection.clientId, clientName: clients[activeConnection.clientId]?.name, tabs, registeredClients: Object.keys(clients).length };
  }

  // ---- WebSocket relay server ----
  const wss = new WebSocketServer({ port, host: relayHost });
  console.log(`[artifice] Relay server listening on ${relayHost}:${port}`);

  wss.on("error", (err) => console.error(`[artifice] Server error: ${err.message}`));

  wss.on("connection", (ws, req) => {
    let clientId = null;
    let pingInterval = null;

    const authTimeout = setTimeout(() => {
      if (!clientId) {
        console.warn("[artifice] Auth timeout — closing unauthenticated connection");
        ws.close(4001, "Auth timeout");
      }
    }, 15000);

    function completeAuth(token) {
      if (clientId) return false;
      if (ws.readyState !== ws.OPEN) return false;
      const validated = validateToken(token);
      if (!validated) {
        console.warn("[artifice] Connection rejected: invalid token");
        ws.send(JSON.stringify({ method: "auth", error: "Invalid token" }));
        ws.close(4001, "Invalid token");
        return false;
      }
      clientId = validated;
      if (!clients[clientId]) {
        console.warn(`[artifice] Token valid but client record missing: ${clientId}`);
        ws.close(4001, "Client record not found");
        return false;
      }
      console.log(`[artifice] Client authenticated: ${clientId}`);
      if (activeConnection) {
        try { activeConnection.ws.close(4002, "Replaced"); } catch {}
        for (const [, pending] of pendingCdpRequests) {
          clearTimeout(pending.timer);
          pending.reject(new Error("Connection replaced"));
        }
        pendingCdpRequests.clear();
      }
      activeConnection = { ws, clientId, tabs: new Map() };
      clients[clientId].lastConnected = new Date().toISOString();
      clients[clientId].connected = true;
      save();
      ws.send(JSON.stringify({ method: "auth", ok: true, version: PROTOCOL_VERSION }));
      pingInterval = setInterval(() => {
        if (ws.readyState === ws.OPEN) {
          try { ws.send(JSON.stringify({ method: "ping" })); } catch {}
        }
      }, 30000);
      return true;
    }

    ws.on("message", (data) => {
      try {
        const msg = JSON.parse(String(data));

        if (!clientId) {
          if (msg.method !== "auth" || !msg.token) {
            clearTimeout(authTimeout);
            ws.close(4001, "Expected auth message");
            return;
          }
          if (msg.version !== PROTOCOL_VERSION) {
            clearTimeout(authTimeout);
            ws.send(JSON.stringify({ method: "auth", error: `Protocol version mismatch — expected ${PROTOCOL_VERSION}, got ${msg.version ?? "none"}` }));
            ws.close(4001, "Protocol version mismatch");
            return;
          }
          clearTimeout(authTimeout);
          completeAuth(msg.token);
          return;
        }

        handleExtensionMessage(msg);
      } catch (err) { console.warn(`[artifice] Bad message: ${err.message}`); }
    });

    ws.on("close", () => {
      clearTimeout(authTimeout);
      if (!clientId) return;
      console.log(`[artifice] Client disconnected: ${clientId}`);
      clearInterval(pingInterval);
      if (activeConnection?.ws === ws) {
        activeConnection = null;
        clients[clientId].connected = false;
        save();
      }
    });

    ws.on("error", (err) => console.warn(`[artifice] WS error: ${err.message}`));
  });

  function close() { wss.close(); }

  return { sendCdpCommand, createPairingCode, redeemPairingCode, getStatus, close };
}

// ---- Plugin entry point ----
export default function register(api, config = {}) {
  const port = config.relayPort || RELAY_PORT;
  const clientsFile = config.clientsFile || CLIENTS_FILE;
  const relayHost = config.relayHost || "127.0.0.1";

  if (!relayInstances.has(port)) {
    relayInstances.set(port, createRelay(port, clientsFile, relayHost));
  }
  const relay = relayInstances.get(port);

  api.registerTool({
    name: "artifice_cdp",
    description: "Send a CDP (Chrome DevTools Protocol) command to the connected Artífice client browser. Use for form filling, clicking, navigating, screenshots, file upload.",
    parameters: {
      type: "object",
      properties: {
        method: { type: "string", description: "CDP method (e.g. Page.navigate, Runtime.evaluate, Page.captureScreenshot)" },
        params: { type: "string", description: 'CDP method parameters as a JSON-encoded object string. Example: \'{"url":"https://example.com"}\' for Page.navigate. Omit or pass \'{}\' if the method takes no parameters.' },
        sessionId: { type: "string", description: "Target session ID. Omit for the first attached tab." },
      },
      required: ["method"],
    },
    async execute(_id, args) {
      const { method, sessionId: sid } = args;
      let params;
      if (typeof args.params === "string") {
        try { params = args.params ? JSON.parse(args.params) : undefined; }
        catch { return { error: "params is not valid JSON" }; }
      } else {
        params = args.params;
      }
      const status = relay.getStatus();
      if (!status.connected) return { error: "No client browser connected." };
      let sessionId = sid;
      if (!sessionId) {
        if (status.tabs.length === 1) sessionId = status.tabs[0].sessionId;
        else if (status.tabs.length > 1) return { error: `${status.tabs.length} tabs tracked — provide sessionId. Call artifice_status to list them.` };
      }
      try { return { result: await relay.sendCdpCommand(method, params, sessionId) }; }
      catch (err) { return { error: err.message }; }
    },
  });

  api.registerTool({
    name: "artifice_status",
    description: "Check Artífice connection status — is a client browser connected? Which tabs are shared?",
    parameters: { type: "object", properties: {} },
    async execute() {
      return relay.getStatus();
    },
  });

  api.registerTool({
    name: "artifice_pair",
    description: "Generate a 6-digit pairing code for a new Artífice client. Send this code via WhatsApp. Valid for 5 minutes.",
    parameters: {
      type: "object",
      properties: { clientName: { type: "string", description: "Client name (e.g. 'Juan - Gasolinera Norte')" } },
      required: ["clientName"],
    },
    async execute(_id, args) {
      const { code, expiresAt } = relay.createPairingCode(args.clientName);
      return { code, expiresAt, message: `Pairing code: ${code}. Valid for 5 minutes.` };
    },
  });

  api.registerTool({
    name: "artifice_redeem",
    description: "Redeem a pairing code entered by a client. Returns their connection token.",
    parameters: {
      type: "object",
      properties: { code: { type: "string", description: "6-digit pairing code" } },
      required: ["code"],
    },
    async execute(_id, args) {
      return relay.redeemPairingCode(args.code);
    },
  });
}
