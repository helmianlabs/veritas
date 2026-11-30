#!/usr/bin/env node
/**
 * Local Companion Process (Chrome Native Messaging Host).
 *
 * Bridges the Veritas browser extension (which owns the SQLite-WASM store and
 * cannot open a listening port) to:
 *   - Front Door B: Read-only Plain Local HTTP API bound strictly to 127.0.0.1
 *   - Front Door A: Read-only MCP Server (connects via GatewayClient over 127.0.0.1)
 *
 * Protocol on stdin/stdout: Chrome Native Messaging (4-byte LE uint32 length + UTF-8 JSON).
 * Never writes non-protocol text to stdout.
 */

import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeNativeMessage, NativeMessageDecoder } from "./native-messaging.mjs";
import { startLocalApiServer } from "../local-api.mjs";

const ALLOWED_GATEWAY_METHODS = new Set(["query", "list_gaps", "verify_artifact"]);
const DEFAULT_PORT = Number(process.env.VERITAS_GATEWAY_PORT ?? 19471);
const DEFAULT_TIMEOUT_MS = Number(process.env.VERITAS_GATEWAY_TIMEOUT_MS ?? 15000);

export class NativeMessagingBridge {
  constructor({ input = process.stdin, output = process.stdout, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
    this.input = input;
    this.output = output;
    this.timeoutMs = timeoutMs;
    this._seq = 0;
    this._pending = new Map();
    this._closed = false;

    this._decoder = new NativeMessageDecoder(
      (msg) => this._handleIncoming(msg),
      (err) => {
        this._rejectAll(err);
      }
    );

    this._onData = (chunk) => this._decoder.push(chunk);
    this._onEnd = () => {
      this._closed = true;
      this._rejectAll(new Error("Native messaging peer disconnected"));
    };

    this.input.on("data", this._onData);
    this.input.on("end", this._onEnd);
    this.input.on("close", this._onEnd);
  }

  sendRaw(message) {
    if (this._closed) {
      throw new Error("Native messaging channel is closed");
    }
    const frame = encodeNativeMessage(message);
    this.output.write(frame);
  }

  _handleIncoming(message) {
    if (!message || typeof message !== "object") {
      return;
    }
    if (message.type === "query_response" && typeof message.id === "string") {
      const entry = this._pending.get(message.id);
      if (!entry) {
        return;
      }
      clearTimeout(entry.timer);
      this._pending.delete(message.id);
      if (message.error) {
        entry.reject(new Error(String(message.error)));
      } else {
        entry.resolve(message.result);
      }
    }
  }

  execute(method, params = {}) {
    if (!ALLOWED_GATEWAY_METHODS.has(method)) {
      return Promise.resolve({
        ok: false,
        results: [],
        total_matches: 0,
        reason_code: "UNKNOWN_METHOD",
        error: `Unsupported read-only gateway method: ${String(method)}`
      });
    }
    if (this._closed) {
      return Promise.reject(
        Object.assign(new Error("Extension native messaging channel is closed"), {
          statusCode: 503,
          reasonCode: "EXTENSION_DISCONNECTED"
        })
      );
    }

    const id = `req-${++this._seq}`;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        reject(
          Object.assign(new Error(`Extension query timed out after ${this.timeoutMs}ms`), {
            statusCode: 504,
            reasonCode: "GATEWAY_TIMEOUT"
          })
        );
      }, this.timeoutMs);

      this._pending.set(id, { resolve, reject, timer });
      try {
        this.sendRaw({ type: "query_request", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        this._pending.delete(id);
        reject(err);
      }
    });
  }

  _rejectAll(err) {
    for (const [id, entry] of this._pending.entries()) {
      clearTimeout(entry.timer);
      entry.reject(err);
      this._pending.delete(id);
    }
  }

  close() {
    this._closed = true;
    this.input.off("data", this._onData);
    this.input.off("end", this._onEnd);
    this.input.off("close", this._onEnd);
    this._rejectAll(new Error("Native messaging bridge closed"));
  }
}

export async function startNativeGatewayHost(options = {}) {
  const bridge = new NativeMessagingBridge({
    input: options.input ?? process.stdin,
    output: options.output ?? process.stdout,
    timeoutMs: options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  });

  const api = await startLocalApiServer(bridge, {
    host: "127.0.0.1",
    port: options.port ?? DEFAULT_PORT
  });

  // Notify the Chrome extension of the bound localhost endpoint.
  bridge.sendRaw({
    type: "gateway_ready",
    host: api.host,
    port: api.port,
    base_url: api.baseUrl
  });

  const shutdown = async () => {
    bridge.close();
    await api.close();
  };

  return { bridge, api, shutdown };
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isDirectRun) {
  const port = Number.isFinite(DEFAULT_PORT) ? DEFAULT_PORT : 19471;
  const host = await startNativeGatewayHost({ port });

  const cleanup = async () => {
    try {
      await host.shutdown();
    } finally {
      process.exit(0);
    }
  };

  process.stdin.once("end", cleanup);
  process.once("SIGINT", cleanup);
  process.once("SIGTERM", cleanup);
}
