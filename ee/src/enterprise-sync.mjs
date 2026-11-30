// Veritas Enterprise Edition (EE) - Enterprise Provenance Synchronization
// (c) 2026 DairyForge LLC / Helmian Labs. Enterprise License Required.

/**
 * Enterprise Provenance Synchronizer.
 * Exports verified deterministic SHA-256 artifact digests, claim edges, and named gaps
 * to an enterprise data warehouse or central Helmian Veritas Cluster.
 */
export class EnterpriseProvenanceSync {
  constructor({
    endpoint = process.env.VERITAS_EE_ENDPOINT || 'https://helmian.cloud/api/v1/veritas/sync',
    apiKey = process.env.VERITAS_EE_LICENSE_KEY,
    orgId = process.env.VERITAS_EE_ORG_ID || 'default-org',
    logger = console
  } = {}) {
    this.endpoint = endpoint;
    this.apiKey = apiKey;
    this.orgId = orgId;
    this.logger = logger;
  }

  /**
   * Sync a batch of verified artifacts and claims from the local SQLite store.
   */
  async syncBatch(artifacts = [], claims = []) {
    if (!this.apiKey) {
      this.logger.warn('[Veritas EE] Enterprise sync skipped: No VERITAS_EE_LICENSE_KEY set.');
      return { ok: false, reason: 'NO_LICENSE_KEY' };
    }

    const payload = {
      orgId: this.orgId,
      timestamp: new Date().toISOString(),
      artifactCount: artifacts.length,
      artifacts: artifacts.map(a => ({
        artifact_id: a.artifact_id,
        sha256: a.sha256,
        byte_length: a.byte_length,
        retrieved_at: a.retrieved_at,
        canonical_url: a.canonical_url
      })),
      claims: claims.map(c => ({
        claim_id: c.claim_id,
        statement: c.statement,
        status: c.status,
        gap_name: c.gap_name || null
      }))
    };

    try {
      const res = await fetch(this.endpoint, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Bearer ${this.apiKey}`,
          'X-Veritas-Org': this.orgId
        },
        body: JSON.stringify(payload)
      });

      if (!res.ok) {
        throw new Error(`Enterprise sync endpoint returned HTTP ${res.status}`);
      }

      const result = await res.json();
      return { ok: true, synced: payload.artifactCount, remoteVersion: result.version };
    } catch (err) {
      this.logger.error(`[Veritas EE] Sync failed: ${err.message}`);
      return { ok: false, error: err.message };
    }
  }
}
