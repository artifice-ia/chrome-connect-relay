/**
 * Artífice Connect Plugin — Remote browser relay for OpenClaw
 */

import { WebSocketServer } from "ws";
import { randomBytes, randomInt, createHash, timingSafeEqual } from "node:crypto";
import { readFileSync, writeFileSync, renameSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(dirname(fileURLToPath(import.meta.url)));
export const RELAY_PORT = 18792;
export const CLIENTS_FILE = join(__dirname, "clients.json");
const PAIRING_CODE_TTL_MS = 5 * 60 * 1000;
const TOKEN_TTL_MS = 8 * 60 * 60 * 1000;
const PROTOCOL_VERSION = 1;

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
const stderrLogger = {
  log: (...args) => console.error(...args),
  info: (...args) => console.error(...args),
  warn: (...args) => console.error(...args),
  error: (...args) => console.error(...args),
};

function createRelay(port, clientsFile, relayHost = "127.0.0.1", logger = stderrLogger) {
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
        if (sessionId && activeConnection) {
          if (activeConnection.tabs.size < 50) {
            activeConnection.tabs.set(sessionId, targetInfo || {});
          } else {
            logger.warn("[artifice] Tab limit (50) reached, ignoring Target.attachedToTarget");
          }
        }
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
    logger.warn(`[artifice] Unhandled extension message shape: ${JSON.stringify(msg).slice(0, 200)}`);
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
      if (pendingCdpRequests.size >= 20) {
        reject(new Error("Too many pending CDP commands — try again shortly"));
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
    // save() before delete: if disk write fails the code remains usable for retry.
    // No race risk — this path is synchronous; no await between read and delete.
    clients[info.clientId] = { name: info.clientName, tokenHash: hashToken(info.token), createdAt: new Date().toISOString(), expiresAt: new Date(Date.now() + TOKEN_TTL_MS).toISOString(), connected: false, lastConnected: null };
    save();
    pairingCodes.delete(code);
    redeemWindow.count++;
    return { clientId: info.clientId, token: info.token };
  }

  function getStatus() {
    if (!activeConnection) return { connected: false, message: "No client browser connected.", registeredClients: Object.keys(clients).length };
    const tabs = [];
    for (const [sid, info] of activeConnection.tabs.entries()) tabs.push({ sessionId: sid, title: info.title, url: info.url });
    return { connected: true, clientId: activeConnection.clientId, clientName: clients[activeConnection.clientId]?.name, tabs, registeredClients: Object.keys(clients).length };
  }

  // ---- WebSocket relay server ----
  const wss = new WebSocketServer({ port, host: relayHost, maxPayload: 1024 * 1024 });
  const listening = new Promise((resolve, reject) => {
    wss.once("listening", resolve);
    wss.once("error", reject);
  });
  wss.on("listening", () => logger.info(`[artifice] Relay server listening on ${relayHost}:${port}`));

  wss.on("error", (err) => logger.error(`[artifice] Server error: ${err.message}`));

  wss.on("connection", (ws, req) => {
    let clientId = null;
    let pingInterval = null;

    const authTimeout = setTimeout(() => {
      if (!clientId) {
        logger.warn("[artifice] Auth timeout — closing unauthenticated connection");
        ws.close(4001, "Auth timeout");
      }
    }, 15000);

    function completeAuth(token) {
      if (clientId) return false;
      if (ws.readyState !== ws.OPEN) return false;
      const validated = validateToken(token);
      if (!validated) {
        logger.warn("[artifice] Connection rejected: invalid token");
        try { ws.send(JSON.stringify({ method: "auth", error: "Invalid token" })); } catch {}
        ws.close(4001, "Invalid token");
        return false;
      }
      clientId = validated;
      if (!clients[clientId]) {
        logger.warn(`[artifice] Token valid but client record missing: ${clientId}`);
        ws.close(4001, "Client record not found");
        return false;
      }
      logger.info(`[artifice] Client authenticated: ${clientId}`);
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
            try { ws.send(JSON.stringify({ method: "auth", error: `Protocol version mismatch — expected ${PROTOCOL_VERSION}, got ${msg.version ?? "none"}` })); } catch {}
            ws.close(4001, "Protocol version mismatch");
            return;
          }
          clearTimeout(authTimeout);
          completeAuth(msg.token);
          return;
        }

        if (activeConnection?.ws !== ws) return; // stale replaced connection
        handleExtensionMessage(msg);
      } catch (err) { logger.warn(`[artifice] Bad message: ${err.message}`); }
    });

    ws.on("close", () => {
      clearTimeout(authTimeout);
      if (!clientId) return;
      logger.info(`[artifice] Client disconnected: ${clientId}`);
      clearInterval(pingInterval);
      if (activeConnection?.ws === ws) {
        activeConnection = null;
        clients[clientId].connected = false;
        save();
      }
    });

    ws.on("error", (err) => logger.warn(`[artifice] WS error: ${err.message}`));
  });

  function close() { wss.close(); }

  return { sendCdpCommand, createPairingCode, redeemPairingCode, getStatus, close, wss, listening };
}

