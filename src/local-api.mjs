/**
 * Front Door B — Read-only Plain Local HTTP API.
 *
 * - Uses the exact same query engine (or native-messaging gateway executor) as Front Door A (MCP).
 * - Returns the exact same JSON response shape as MCP.
 * - Strictly read-only (rejects PUT/PATCH/DELETE).
 * - Strictly bound to localhost (127.0.0.1) only.
 */

import http from "node:http";

const ALLOWED_BIND_HOSTS = new Set(["127.0.0.1", "localhost"]);
const ALLOWED_HOST_HEADER_RE = /^(127\.0\.0\.1|localhost|\[::1\])(:\d{1,5})?$/i;
const MAX_REQUEST_BODY_BYTES = 256 * 1024;

function sendJson(res, statusCode, payload) {
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(body, "utf8"),
    "Cache-Control": "no-store"
  });
  res.end(body);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;

    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > MAX_REQUEST_BODY_BYTES) {
        reject(Object.assign(new Error("Request body too large"), { statusCode: 413, reasonCode: "PAYLOAD_TOO_LARGE" }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });

    req.on("end", () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8")));
      } catch {
        reject(Object.assign(new Error("Invalid JSON body"), { statusCode: 400, reasonCode: "INVALID_JSON" }));
      }
    });

    req.on("error", reject);
  });
}

function parseOptionalInt(raw) {
  if (raw === null || raw === undefined || raw === "") {
    return undefined;
  }
  const n = Number(raw);
  return Number.isInteger(n) ? n : raw;
}

export function createLocalApiServer(executor) {
  if (!executor || typeof executor.execute !== "function") {
    throw new TypeError("createLocalApiServer requires an executor with execute(method, params)");
  }

  return http.createServer(async (req, res) => {
    try {
      const hostHeader = req.headers?.host;
      if (hostHeader && !ALLOWED_HOST_HEADER_RE.test(String(hostHeader).trim())) {
        sendJson(res, 403, {
          ok: false,
          results: [],
          total_matches: 0,
          reason_code: "FORBIDDEN_HOST",
          error: `Local API only accepts localhost Host headers; refused "${String(hostHeader)}"`
        });
        return;
      }

      const method = (req.method || "GET").toUpperCase();
      if (method !== "GET" && method !== "POST") {
        sendJson(res, 405, {
          ok: false,
          results: [],
          total_matches: 0,
          reason_code: "METHOD_NOT_ALLOWED",
          error: "Veritas Local API is strictly read-only"
        });
        return;
      }

      const url = new URL(req.url || "/", "http://127.0.0.1");
      const pathname = url.pathname;

      if (pathname === "/query" && method === "POST") {
        const body = await readJsonBody(req);
        const result = await executor.execute("query", body);
        sendJson(res, result?.ok === false ? 400 : 200, result);
        return;
      }

      if (pathname === "/query" && method === "GET") {
        let filters = {};
        const rawFilters = url.searchParams.get("filters");
        if (rawFilters) {
          try {
            filters = JSON.parse(rawFilters);
          } catch {
            sendJson(res, 400, {
              ok: false,
              query: null,
              total_matches: 0,
              count: 0,
              reason_code: "INVALID_FILTER",
              results: [],
              named_gaps: [],
              error: "filters query parameter must be valid JSON"
            });
            return;
          }
        }
        const params = {
          node_type: url.searchParams.get("node_type") ?? undefined,
          filters,
          depth: parseOptionalInt(url.searchParams.get("depth")),
          limit: parseOptionalInt(url.searchParams.get("limit")),
          offset: parseOptionalInt(url.searchParams.get("offset"))
        };
        const result = await executor.execute("query", params);
        sendJson(res, result?.ok === false ? 400 : 200, result);
        return;
      }

      if (pathname === "/gaps" && method === "GET") {
        const params = {
          cluster_id: url.searchParams.get("cluster_id") ?? undefined,
          limit: parseOptionalInt(url.searchParams.get("limit")),
          offset: parseOptionalInt(url.searchParams.get("offset"))
        };
        const result = await executor.execute("list_gaps", params);
        sendJson(res, result?.ok === false ? 400 : 200, result);
        return;
      }

      const verifyMatch = pathname.match(/^\/artifacts\/([^/]*)\/verify$/);
      if (verifyMatch && method === "GET") {
        let artifactId;
        try {
          artifactId = decodeURIComponent(verifyMatch[1]);
        } catch {
          sendJson(res, 400, {
            ok: false,
            artifact_id: null,
            verified: false,
            reason_code: "INVALID_ARTIFACT_ID",
            error: "artifact_id contains invalid URL percent-encoding"
          });
          return;
        }
        const result = await executor.execute("verify_artifact", { artifact_id: artifactId });
        sendJson(res, result?.ok === false ? 400 : 200, result);
        return;
      }

      sendJson(res, 404, {
        ok: false,
        results: [],
        total_matches: 0,
        reason_code: "NOT_FOUND",
        error: `Route not found: ${method} ${pathname}`
      });
    } catch (err) {
      const statusCode = err?.statusCode || 500;
      sendJson(res, statusCode, {
        ok: false,
        results: [],
        total_matches: 0,
        reason_code: err?.reasonCode || "GATEWAY_ERROR",
        error: err?.message || "Internal error"
      });
    }
  });
}

export async function startLocalApiServer(executor, options = {}) {
  const requestedHost = options.host ?? "127.0.0.1";
  if (!ALLOWED_BIND_HOSTS.has(requestedHost)) {
    throw new Error(
      `Front Door B (Plain Local API) must bind to localhost only (127.0.0.1); refused host "${requestedHost}"`
    );
  }
  const port = options.port ?? 19471;
  const server = createLocalApiServer(executor);

  await new Promise((resolve, reject) => {
    const onError = (err) => {
      server.off("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.off("error", onError);
      resolve();
    };
    server.once("error", onError);
    server.once("listening", onListening);
    // Always bind explicitly to IPv4 loopback 127.0.0.1.
    server.listen(port, "127.0.0.1");
  });

  const address = server.address();
  return {
    server,
    host: "127.0.0.1",
    port: address.port,
    baseUrl: `http://127.0.0.1:${address.port}`,
    close: () =>
      new Promise((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}
