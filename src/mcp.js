import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { createRelay } from "./relay.js";

const stderrLogger = {
  log: (...args) => console.error(...args),
  info: (...args) => console.error(...args),
  warn: (...args) => console.error(...args),
  error: (...args) => console.error(...args),
};

function textResult(result) {
  return { content: [{ type: "text", text: JSON.stringify(result) }] };
}

function errorResult(error) {
  const message = error instanceof Error ? error.message : String(error);
  return { content: [{ type: "text", text: JSON.stringify({ error: message }) }], isError: true };
}

export function createMcpServer(port, clientsFile, relayHost = "127.0.0.1", logger = stderrLogger) {
  const relay = createRelay(port, clientsFile, relayHost, logger);
  const server = new McpServer({ name: "artifice-connect", version: "1.0.0" });

  server.registerTool(
    "artifice_cdp",
    {
      description: "Send a CDP (Chrome DevTools Protocol) command to the connected Artífice client browser.",
      inputSchema: {
        method: z.string().describe("CDP method (e.g. Page.navigate, Runtime.evaluate, Page.captureScreenshot)"),
        params: z.record(z.unknown()).optional().describe("CDP method parameters as an object."),
        sessionId: z.string().optional().describe("Target session ID. Omit for the first attached tab."),
      },
    },
    async ({ method, params, sessionId: requestedSessionId }) => {
      try {
        const status = relay.getStatus();
        if (!status.connected) throw new Error("No client browser connected.");

        let sessionId = requestedSessionId;
        if (!sessionId) {
          if (status.tabs.length === 1) sessionId = status.tabs[0].sessionId;
          else if (status.tabs.length > 1) throw new Error(`${status.tabs.length} tabs tracked — provide sessionId. Call artifice_status to list them.`);
        }

        return textResult({ result: await relay.sendCdpCommand(method, params, sessionId) });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.registerTool(
    "artifice_status",
    {
      description: "Check Artífice connection status — is a client browser connected? Which tabs are shared?",
      inputSchema: {},
    },
    async () => {
      try {
        return textResult(relay.getStatus());
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return { server, relay };
}
