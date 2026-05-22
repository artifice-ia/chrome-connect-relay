import { CLIENTS_FILE, RELAY_PORT, createRelay } from "./relay.js";

// ---- Per-port instance registry ----
const relayInstances = new Map();

// ---- Plugin entry point ----
export default function register(api, config = {}) {
  if (config.noRelay || process.env.ARTIFICE_NO_RELAY) return;

  const port = config.relayPort || RELAY_PORT;
  const clientsFile = config.clientsFile || CLIENTS_FILE;
  const relayHost = config.relayHost || "127.0.0.1";

  if (!relayInstances.has(port)) {
    const r = createRelay(port, clientsFile, relayHost);
    r.listening.catch((err) => {
      console.error(`[artifice] Relay failed to bind on port ${port}: ${err.message} — artifice tools will not work`);
    });
    relayInstances.set(port, r);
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
