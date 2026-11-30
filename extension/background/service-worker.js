/**
 * Veritas Chrome MV3 Background Service Worker.
 *
 * Loads SQLite compiled to WebAssembly from extension/vendor/sql-wasm-browser.wasm,
 * persists the SQLite database in chrome.storage.local, runs VeritasQueryEngine,
 * and bridges queries over Chrome Native Messaging (com.helmian.veritas.gateway).
 */

import initSqlJs from "../vendor/sql-wasm-browser.mjs";
import { VeritasStore } from "../lib/storage.mjs";
import { VeritasQueryEngine } from "../lib/query-engine.mjs";
import { ExtensionGatewayBridge } from "./gateway-bridge.mjs";

export const NATIVE_HOST_NAME = "com.helmian.veritas.gateway";

let bridgePromise = null;
let nativePort = null;

async function initBridge() {
  const wasmUrl = chrome.runtime.getURL("vendor/sql-wasm-browser.wasm");
  const wasmResp = await fetch(wasmUrl);
  const wasmBinary = await wasmResp.arrayBuffer();

  const store = await VeritasStore.open({
    initSqlJs,
    sqlJsConfig: { wasmBinary },
    storageArea: chrome.storage.local,
    autoPersist: true
  });

  const engine = new VeritasQueryEngine(store);
  return new ExtensionGatewayBridge({ store, engine });
}

function getBridge() {
  if (!bridgePromise) {
    bridgePromise = initBridge().catch((err) => {
      bridgePromise = null;
      throw err;
    });
  }
  return bridgePromise;
}

function connectNativeHost() {
  if (nativePort) {
    return nativePort;
  }

  nativePort = chrome.runtime.connectNative(NATIVE_HOST_NAME);

  nativePort.onMessage.addListener(async (message) => {
    try {
      const bridge = await getBridge();
      const reply = await bridge.handleNativeMessage(message);
      if (reply && nativePort) {
        nativePort.postMessage(reply);
      }
    } catch (err) {
      if (message?.type === "query_request" && message?.id && nativePort) {
        nativePort.postMessage({
          type: "query_response",
          id: message.id,
          error: err?.message || "Extension query execution error"
        });
      }
    }
  });

  nativePort.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    nativePort = null;
  });

  return nativePort;
}

chrome.runtime.onInstalled.addListener(() => {
  void getBridge().then(() => connectNativeHost());
});

chrome.runtime.onStartup.addListener(() => {
  void getBridge().then(() => connectNativeHost());
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  getBridge()
    .then((bridge) => bridge.handleExtensionMessage(message))
    .then((response) => sendResponse(response))
    .catch((err) =>
      sendResponse({
        ok: false,
        reason_code: "EXTENSION_ERROR",
        error: err?.message || "Unexpected extension error"
      })
    );
  return true;
});

void getBridge().then(() => connectNativeHost());
