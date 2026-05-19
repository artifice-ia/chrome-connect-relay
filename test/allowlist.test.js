import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { CDP_ALLOWED, createRelay } from "../index.js";

// ---- Set membership (policy correctness) ----

test("allowed methods are present in CDP_ALLOWED", () => {
  const allowed = [
    "Page.navigate", "Page.captureScreenshot", "Page.reload", "Page.handleJavaScriptDialog",
    "Runtime.evaluate", "Runtime.callFunctionOn",
    "Input.dispatchMouseEvent", "Input.dispatchKeyEvent", "Input.insertText",
    "DOM.querySelector", "DOM.setFileInputFiles", "DOM.focus",
  ];
  for (const method of allowed) {
    assert.equal(CDP_ALLOWED.has(method), true, `expected ${method} to be allowed`);
  }
});

test("blocked methods are absent from CDP_ALLOWED", () => {
  const blocked = [
    "Page.close", "Page.crash", "Page.addScriptToEvaluateOnNewDocument",
    "Page.setDocumentContent", "Page.setBypassCSP", "Page.setDownloadBehavior",
    "Page.createIsolatedWorld", "Runtime.terminateExecution",
    "DOM.setOuterHTML", "DOM.removeNode", "DOM.getFileInfo",
    "Browser.getVersion", "Debugger.enable", "Fetch.enable",
    "Security.setIgnoreCertificateErrors",
  ];
  for (const method of blocked) {
    assert.equal(CDP_ALLOWED.has(method), false, `expected ${method} to be blocked`);
  }
});

// ---- Enforcement path (sendCdpCommand behavior) ----

let relay;
before(() => { relay = createRelay(19998, "/dev/null"); });
after(() => { relay.close(); });

test("sendCdpCommand rejects blocked method with 'CDP method not allowed'", async () => {
  await assert.rejects(
    () => relay.sendCdpCommand("Page.close"),
    (err) => {
      assert.equal(err.message, "CDP method not allowed: Page.close");
      return true;
    }
  );
});

test("sendCdpCommand rejects Runtime.terminateExecution with 'CDP method not allowed'", async () => {
  await assert.rejects(
    () => relay.sendCdpCommand("Runtime.terminateExecution"),
    (err) => {
      assert.equal(err.message, "CDP method not allowed: Runtime.terminateExecution");
      return true;
    }
  );
});

test("sendCdpCommand passes allowlist for allowed method (fails on no connection, not on allowlist)", async () => {
  await assert.rejects(
    () => relay.sendCdpCommand("Page.navigate", { url: "https://example.com" }),
    (err) => {
      assert.equal(err.message, "No client browser connected");
      return true;
    }
  );
});
