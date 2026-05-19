import { test } from "node:test";
import assert from "node:assert/strict";
import { CDP_ALLOWED } from "../index.js";

test("allowed methods pass the allowlist check", () => {
  const allowed = [
    "Page.navigate",
    "Page.captureScreenshot",
    "Page.reload",
    "Page.handleJavaScriptDialog",
    "Runtime.evaluate",
    "Runtime.callFunctionOn",
    "Input.dispatchMouseEvent",
    "Input.dispatchKeyEvent",
    "Input.insertText",
    "DOM.querySelector",
    "DOM.setFileInputFiles",
    "DOM.focus",
  ];
  for (const method of allowed) {
    assert.equal(CDP_ALLOWED.has(method), true, `expected ${method} to be allowed`);
  }
});

test("blocked methods fail the allowlist check", () => {
  const blocked = [
    "Page.close",
    "Page.crash",
    "Page.addScriptToEvaluateOnNewDocument",
    "Page.setDocumentContent",
    "Page.setBypassCSP",
    "Page.setDownloadBehavior",
    "Page.createIsolatedWorld",
    "Runtime.terminateExecution",
    "DOM.setOuterHTML",
    "DOM.removeNode",
    "DOM.getFileInfo",
    "Browser.getVersion",
    "Debugger.enable",
    "Fetch.enable",
    "Security.setIgnoreCertificateErrors",
  ];
  for (const method of blocked) {
    assert.equal(CDP_ALLOWED.has(method), false, `expected ${method} to be blocked`);
  }
});
