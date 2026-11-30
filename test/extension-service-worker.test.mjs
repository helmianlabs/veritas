import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import { encodeNativeMessage, NativeMessageDecoder } from "../src/gateway/native-messaging.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

test("MV3 extension/background/service-worker.js runs bundled SQLite-WASM, persists to chrome.storage.local, and bridges via native messaging", async () => {
  const storageMap = new Map();
  const onMessageListeners = [];
  const nativePortListeners = [];
  let connectedHostName = null;
  let readyResolve;
  const readyPromise = new Promise((resolve) => {
    readyResolve = resolve;
  });

  // Spawn real companion native-host process on an ephemeral localhost port.
  const hostProc = spawn(
    process.execPath,
    [path.join(rootDir, "src", "gateway", "native-host.mjs")],
    {
      env: { ...process.env, VERITAS_GATEWAY_PORT: "0" },
      stdio: ["pipe", "pipe", "pipe"]
    }
  );

  const decoder = new NativeMessageDecoder((msg) => {
    if (msg.type === "gateway_ready") {
      readyResolve(msg);
    }
    for (const listener of nativePortListeners) {
      listener(msg);
    }
  });
  hostProc.stdout.on("data", (chunk) => decoder.push(chunk));

  // Intercept chrome-extension:// fetch for bundled sql-wasm-browser.wasm while preserving real HTTP fetch.
  const origFetch = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const urlStr = typeof input === "string" ? input : input?.url || "";
    if (urlStr.startsWith("chrome-extension://veritas-test/")) {
      const rel = urlStr.slice("chrome-extension://veritas-test/".length);
      const buf = fs.readFileSync(path.join(rootDir, "extension", rel));
      return {
        ok: true,
        status: 200,
        async arrayBuffer() {
          return buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);
        }
      };
    }
    return origFetch(input, init);
  };

  globalThis.chrome = {
    storage: {
      local: {
        async get(keys) {
          const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
          const out = {};
          for (const k of list) {
            if (storageMap.has(k)) out[k] = storageMap.get(k);
          }
          return out;
        },
        async set(items) {
          for (const [k, v] of Object.entries(items)) storageMap.set(k, v);
        },
        async remove(keys) {
          for (const k of Array.isArray(keys) ? keys : [keys]) storageMap.delete(k);
        }
      }
    },
    runtime: {
      getURL(rel) {
        return `chrome-extension://veritas-test/${rel}`;
      },
      connectNative(hostName) {
        connectedHostName = hostName;
        return {
          onMessage: {
            addListener(fn) {
              nativePortListeners.push(fn);
            }
          },
          onDisconnect: {
            addListener() {}
          },
          postMessage(msg) {
            hostProc.stdin.write(encodeNativeMessage(msg));
          }
        };
      },
      onInstalled: { addListener() {} },
      onStartup: { addListener() {} },
      onMessage: {
        addListener(fn) {
          onMessageListeners.push(fn);
        }
      }
    }
  };

  try {
    const swUrl = pathToFileURL(path.join(rootDir, "extension", "background", "service-worker.js")).href;
    await import(swUrl);

    const ready = await readyPromise;
    assert.equal(connectedHostName, "com.helmian.veritas.gateway");
    assert.equal(ready.host, "127.0.0.1");

    const sendExtMessage = (msg) =>
      new Promise((resolve) => {
        onMessageListeners[0](msg, {}, resolve);
      });

    // Ingest an artifact + supported claim + named gap through the MV3 service worker.
    const ingRes = await sendExtMessage({
      action: "ingest_artifact",
      params: {
        artifact_id: "art-sw-1",
        canonical_url: "https://example.org/sw-doc.txt",
        content_type: "text/plain",
        bytes: new TextEncoder().encode("Service worker persisted bytes.")
      }
    });
    assert.equal(ingRes.ok, true);
    assert.equal(ingRes.artifact.ingest_status, "ok");
    assert.equal(ingRes.artifact.sha256.length, 64);

    await sendExtMessage({
      action: "add_claim",
      params: {
        claim_id: "clm-sw-supported",
        statement: "Supported claim inside service worker.",
        artifact_ids: ["art-sw-1"]
      }
    });
    await sendExtMessage({
      action: "add_claim",
      params: {
        claim_id: "clm-sw-gap",
        statement: "Gap claim inside service worker.",
        gap_name: "sw_missing_evidence"
      }
    });

    // Verify SQLite-WASM persisted to chrome.storage.local.
    assert.ok(storageMap.has("veritas_sqlite_db:meta"));
    assert.ok(storageMap.has("veritas_sqlite_db:chunk:0"));

    // Query through Front Door B (localhost HTTP) -> Native Host -> 4-byte LE stdio -> service-worker.js -> SQLite-WASM!
    const apiRes = await (
      await origFetch(`${ready.base_url}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ node_type: "claim", filters: {}, depth: 1 })
      })
    ).json();

    assert.equal(apiRes.ok, true);
    assert.equal(apiRes.count, 2);
    assert.equal(apiRes.named_gaps.length, 1);
    assert.equal(apiRes.named_gaps[0].gap_name, "sw_missing_evidence");
  } finally {
    globalThis.fetch = origFetch;
    delete globalThis.chrome;
    hostProc.stdin.end();
    await new Promise((resolve) => hostProc.once("exit", resolve));
  }
});
