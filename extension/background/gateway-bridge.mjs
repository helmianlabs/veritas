/**
 * Extension Background Controller.
 *
 * Bridges Chrome Native Messaging requests from the local companion host to the
 * single shared VeritasQueryEngine running against SQLite-WASM in extension storage.
 *
 * Native messaging external traffic is strictly read-only (query, list_gaps, verify_artifact).
 * Zero AI calls. Zero network calls during query execution.
 */

const READ_ONLY_METHODS = new Set(["query", "list_gaps", "verify_artifact"]);

export class ExtensionGatewayBridge {
  constructor({ store, engine }) {
    if (!store || !engine) {
      throw new TypeError("ExtensionGatewayBridge requires { store, engine }");
    }
    this.store = store;
    this.engine = engine;
    this.gatewayInfo = null;
  }

  /**
   * Handle one message received from the Chrome Native Messaging host.
   * Returns a response object to post back on the native port, or null for notifications.
   */
  async handleNativeMessage(message) {
    if (!message || typeof message !== "object") {
      return null;
    }

    if (message.type === "gateway_ready") {
      this.gatewayInfo = {
        host: message.host,
        port: message.port,
        base_url: message.base_url
      };
      return null;
    }

    if (message.type === "query_request") {
      const id = message.id;
      const method = message.method;
      if (!READ_ONLY_METHODS.has(method)) {
        return {
          type: "query_response",
          id,
          result: {
            ok: false,
            results: [],
            total_matches: 0,
            reason_code: "METHOD_NOT_ALLOWED",
            error: `External native gateway is strictly read-only; refused "${String(method)}"`
          }
        };
      }

      const result = await this.engine.execute(method, message.params || {});
      return {
        type: "query_response",
        id,
        result
      };
    }

    return null;
  }

  /**
   * Handle internal extension runtime messages (deterministic ingest & local inspection).
   */
  async handleExtensionMessage(message) {
    if (!message || typeof message !== "object") {
      return { ok: false, reason_code: "INVALID_MESSAGE", error: "Message must be an object" };
    }

    switch (message.action) {
      case "query":
        return await this.engine.query(message.params || {});
      case "list_gaps":
        return await this.engine.listNamedGaps(message.params || {});
      case "verify_artifact":
        return await this.engine.verifyArtifact(message.params?.artifact_id);
      case "upsert_source":
        return { ok: true, source: await this.store.upsertSource(message.params || {}) };
      case "upsert_cluster":
        return { ok: true, cluster: await this.store.upsertCluster(message.params || {}) };
      case "ingest_artifact":
        return { ok: true, artifact: await this.store.ingestArtifact(message.params || {}) };
      case "fetch_and_ingest_artifact":
        return { ok: true, artifact: await this.store.fetchAndIngestArtifact(message.params || {}) };
      case "add_claim":
        return { ok: true, claim: await this.store.addClaim(message.params || {}) };
      case "link_artifact_supports_claim":
        await this.store.linkArtifactSupportsClaim(message.params || {});
        return { ok: true };
      case "link_claim_belongs_to_cluster":
        await this.store.linkClaimBelongsToCluster(message.params || {});
        return { ok: true };
      case "link_artifact_published_by_source":
        await this.store.linkArtifactPublishedBySource(message.params || {});
        return { ok: true };
      case "gateway_status":
        return { ok: true, gateway: this.gatewayInfo };
      default:
        return {
          ok: false,
          reason_code: "UNKNOWN_ACTION",
          error: `Unsupported extension action: ${String(message.action)}`
        };
    }
  }
}
