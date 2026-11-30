/**
 * Localhost-only client connecting Front Door A (MCP server) to the
 * Chrome Native Messaging companion gateway process.
 */

const ALLOWED_HOSTS = new Set(["127.0.0.1", "localhost"]);

export class GatewayClient {
  constructor(baseUrl = process.env.VERITAS_GATEWAY_URL || "http://127.0.0.1:19471") {
    const parsed = new URL(baseUrl);
    if (!ALLOWED_HOSTS.has(parsed.hostname)) {
      throw new Error(`GatewayClient only allows localhost targets; refused "${parsed.hostname}"`);
    }
    this.baseUrl = baseUrl.replace(/\/+$/, "");
  }

  async execute(method, params = {}) {
    if (method === "query") {
      const res = await fetch(`${this.baseUrl}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(params || {})
      });
      return await res.json();
    }

    if (method === "list_gaps") {
      const url = new URL(`${this.baseUrl}/gaps`);
      if (params?.cluster_id !== undefined && params.cluster_id !== null) {
        url.searchParams.set("cluster_id", String(params.cluster_id));
      }
      if (params?.limit !== undefined) {
        url.searchParams.set("limit", String(params.limit));
      }
      if (params?.offset !== undefined) {
        url.searchParams.set("offset", String(params.offset));
      }
      const res = await fetch(url);
      return await res.json();
    }

    if (method === "verify_artifact") {
      const id = encodeURIComponent(String(params?.artifact_id ?? ""));
      const res = await fetch(`${this.baseUrl}/artifacts/${id}/verify`);
      return await res.json();
    }

    return {
      ok: false,
      results: [],
      total_matches: 0,
      reason_code: "UNKNOWN_METHOD",
      error: `Unsupported read-only query engine method: ${String(method)}`
    };
  }
}
