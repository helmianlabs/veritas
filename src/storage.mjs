/**
 * Veritas SQLite-WASM Storage & Deterministic Knowledge Graph Store.
 *
 * Runs identically in:
 *   - Chrome MV3 Extension background service worker (persisting to chrome.storage.local)
 *   - Node.js (for tests and local tooling)
 *
 * Zero AI calls. All hashing, storage, and graph constraints are deterministic code + SQLite.
 */

import { SCHEMA_SQL } from "./schema.mjs";
import { computeSha256Hex, toUint8Array } from "./hash.mjs";

const DEFAULT_STORAGE_KEY = "veritas_sqlite_db";
// 512 KB raw bytes per chunk (~682 KB base64) keeps individual chrome.storage.local items well bounded.
const DEFAULT_CHUNK_BYTES = 512 * 1024;

function encodeBase64(bytes) {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  let binary = "";
  const step = 0x8000;
  for (let i = 0; i < bytes.length; i += step) {
    binary += String.fromCharCode(...bytes.subarray(i, i + step));
  }
  return btoa(binary);
}

function decodeBase64(b64) {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(b64, "base64");
    return new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength);
  }
  const binary = atob(b64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

/**
 * Persists exported SQLite-WASM bytes into chrome.storage.local (or any compatible { get, set, remove } adapter).
 */
export class ExtensionStoragePersistence {
  constructor(storageArea, storageKey = DEFAULT_STORAGE_KEY, chunkBytes = DEFAULT_CHUNK_BYTES) {
    if (!storageArea || typeof storageArea.get !== "function" || typeof storageArea.set !== "function") {
      throw new TypeError("storageArea must provide get() and set() methods (chrome.storage.local compatible)");
    }
    this.storageArea = storageArea;
    this.storageKey = storageKey;
    this.chunkBytes = chunkBytes;
  }

  _metaKey() {
    return `${this.storageKey}:meta`;
  }

  _chunkKey(index) {
    return `${this.storageKey}:chunk:${index}`;
  }

  async load() {
    const metaKey = this._metaKey();
    const metaWrap = await this.storageArea.get(metaKey);
    const meta = metaWrap?.[metaKey];
    if (!meta || typeof meta.chunk_count !== "number" || meta.chunk_count <= 0) {
      return null;
    }

    const keys = [];
    for (let i = 0; i < meta.chunk_count; i++) {
      keys.push(this._chunkKey(i));
    }
    const chunksObj = await this.storageArea.get(keys);
    const decodedChunks = [];
    let totalLength = 0;

    for (let i = 0; i < meta.chunk_count; i++) {
      const b64 = chunksObj?.[keys[i]];
      if (typeof b64 !== "string") {
        throw new Error(`Corrupt extension storage: missing SQLite chunk ${i} of ${meta.chunk_count}`);
      }
      const chunk = decodeBase64(b64);
      decodedChunks.push(chunk);
      totalLength += chunk.byteLength;
    }

    const merged = new Uint8Array(totalLength);
    let offset = 0;
    for (const chunk of decodedChunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return merged;
  }

  async save(bytes) {
    const u8 = toUint8Array(bytes);
    const metaKey = this._metaKey();
    const prevMetaWrap = await this.storageArea.get(metaKey);
    const prevChunkCount = prevMetaWrap?.[metaKey]?.chunk_count || 0;

    const chunkCount = Math.max(1, Math.ceil(u8.byteLength / this.chunkBytes));
    const payload = {};
    for (let i = 0; i < chunkCount; i++) {
      const start = i * this.chunkBytes;
      const end = Math.min(u8.byteLength, start + this.chunkBytes);
      payload[this._chunkKey(i)] = encodeBase64(u8.subarray(start, end));
    }
    payload[metaKey] = {
      chunk_count: chunkCount,
      byte_length: u8.byteLength,
      updated_at: new Date().toISOString()
    };

    await this.storageArea.set(payload);

    if (prevChunkCount > chunkCount && typeof this.storageArea.remove === "function") {
      const staleKeys = [];
      for (let i = chunkCount; i < prevChunkCount; i++) {
        staleKeys.push(this._chunkKey(i));
      }
      await this.storageArea.remove(staleKeys);
    }
  }
}

async function resolveDefaultInitSqlJs() {
  const mod = await import("sql.js");
  return mod.default || mod;
}

export class VeritasStore {
  constructor(db, persistence = null, options = {}) {
    this.db = db;
    this.persistence = persistence;
    this.autoPersist = options.autoPersist ?? Boolean(persistence);
    this._inTransaction = false;
  }

  static async open(options = {}) {
    const initSqlJs = options.initSqlJs || (await resolveDefaultInitSqlJs());
    const SQL = await initSqlJs(options.sqlJsConfig || undefined);

    const persistence = options.storageArea
      ? new ExtensionStoragePersistence(options.storageArea, options.storageKey)
      : null;

    let bytes = options.initialBytes ? toUint8Array(options.initialBytes) : null;
    if (!bytes && persistence) {
      bytes = await persistence.load();
    }

    const db = bytes ? new SQL.Database(bytes) : new SQL.Database();
    db.exec(SCHEMA_SQL);

    const store = new VeritasStore(db, persistence, {
      autoPersist: options.autoPersist ?? Boolean(persistence)
    });

    if (!bytes && persistence) {
      await store.persist();
    }
    return store;
  }

  async persist() {
    if (!this.persistence) {
      return null;
    }
    const bytes = this.exportBytes();
    await this.persistence.save(bytes);
    return bytes.byteLength;
  }

  async _maybePersist() {
    if (this.autoPersist && this.persistence && !this._inTransaction) {
      await this.persist();
    }
  }

  exportBytes() {
    return this.db.export();
  }

  close() {
    this.db.close();
  }

  async runTransaction(fn) {
    if (this._inTransaction) {
      return await fn();
    }
    this._inTransaction = true;
    this.db.exec("BEGIN IMMEDIATE;");
    try {
      const result = await fn();
      this.db.exec("COMMIT;");
      this._inTransaction = false;
      await this._maybePersist();
      return result;
    } catch (err) {
      try {
        this.db.exec("ROLLBACK;");
      } catch {
        // Ignore secondary rollback failure if SQLite already aborted transaction.
      }
      this._inTransaction = false;
      throw err;
    }
  }

  async upsertSource({ source_id, name, canonical_uri = null, source_type = null, created_at = new Date().toISOString() }) {
    if (!source_id || typeof source_id !== "string") {
      throw new TypeError("source_id is required");
    }
    if (!name || typeof name !== "string" || !name.trim()) {
      throw new TypeError("source name is required");
    }
    this.db.run(
      `INSERT INTO sources (source_id, name, canonical_uri, source_type, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(source_id) DO UPDATE SET
         name = excluded.name,
         canonical_uri = excluded.canonical_uri,
         source_type = excluded.source_type`,
      [source_id, name.trim(), canonical_uri, source_type, created_at]
    );
    await this._maybePersist();
    return { source_id, name: name.trim(), canonical_uri, source_type, created_at };
  }

  async upsertCluster({ cluster_id, name, description = null, created_at = new Date().toISOString() }) {
    if (!cluster_id || typeof cluster_id !== "string") {
      throw new TypeError("cluster_id is required");
    }
    if (!name || typeof name !== "string" || !name.trim()) {
      throw new TypeError("cluster name is required");
    }
    this.db.run(
      `INSERT INTO clusters (cluster_id, name, description, created_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(cluster_id) DO UPDATE SET
         name = excluded.name,
         description = excluded.description`,
      [cluster_id, name.trim(), description, created_at]
    );
    await this._maybePersist();
    return { cluster_id, name: name.trim(), description, created_at };
  }

  /**
   * Store an artifact record.
   * - When bytes are provided and ingest_status !== 'failed': computes real SHA-256 over exact bytes and stores both raw_bytes and sha256.
   * - When bytes cannot be fetched (bytes == null or ingest_status === 'failed'): stores sha256 = NULL, raw_bytes = NULL, byte_length = NULL, ingest_status = 'failed'. Never computes a synthetic digest.
   */
  async ingestArtifact({
    artifact_id,
    canonical_url = null,
    local_path = null,
    retrieved_at = new Date().toISOString(),
    content_type = null,
    bytes = null,
    ingest_status = undefined,
    error_reason = null,
    source_id = null
  }) {
    if (!artifact_id || typeof artifact_id !== "string") {
      throw new TypeError("artifact_id is required");
    }
    if (!canonical_url && !local_path) {
      throw new TypeError("Either canonical_url or local_path is required");
    }

    const failed = ingest_status === "failed" || bytes === null || bytes === undefined;
    let status;
    let sha256 = null;
    let rawBytes = null;
    let byteLength = null;
    let storedError = null;

    if (failed) {
      status = "failed";
      sha256 = null;
      rawBytes = null;
      byteLength = null;
      storedError = error_reason || "BYTES_NOT_FETCHED";
    } else {
      rawBytes = toUint8Array(bytes);
      byteLength = rawBytes.byteLength;
      sha256 = await computeSha256Hex(rawBytes);
      status = "ok";
      storedError = null;
    }

    await this.runTransaction(async () => {
      this.db.run(
        `INSERT INTO artifacts (
           artifact_id, canonical_url, local_path, retrieved_at,
           content_type, byte_length, sha256, raw_bytes, ingest_status, error_reason
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(artifact_id) DO UPDATE SET
           canonical_url = excluded.canonical_url,
           local_path = excluded.local_path,
           retrieved_at = excluded.retrieved_at,
           content_type = excluded.content_type,
           byte_length = excluded.byte_length,
           sha256 = excluded.sha256,
           raw_bytes = excluded.raw_bytes,
           ingest_status = excluded.ingest_status,
           error_reason = excluded.error_reason`,
        [
          artifact_id,
          canonical_url,
          local_path,
          retrieved_at,
          content_type,
          byteLength,
          sha256,
          rawBytes,
          status,
          storedError
        ]
      );

      if (source_id) {
        this.db.run(
          `INSERT OR IGNORE INTO artifact_published_by_source (artifact_id, source_id, created_at)
           VALUES (?, ?, ?)`,
          [artifact_id, source_id, retrieved_at]
        );
      }
    });

    return {
      artifact_id,
      canonical_url,
      local_path,
      retrieved_at,
      content_type,
      byte_length: byteLength,
      sha256,
      ingest_status: status,
      error_reason: storedError
    };
  }

  /**
   * Deterministic fetch-and-ingest helper for the extension background ingest path.
   * If the fetch fails or returns a non-OK status, stores sha256 = NULL with ingest_status = 'failed'.
   */
  async fetchAndIngestArtifact({
    artifact_id,
    canonical_url,
    retrieved_at = new Date().toISOString(),
    source_id = null,
    fetcher = globalThis.fetch
  }) {
    if (!canonical_url) {
      throw new TypeError("canonical_url is required for fetchAndIngestArtifact");
    }
    try {
      const response = await fetcher(canonical_url);
      if (!response || !response.ok) {
        return await this.ingestArtifact({
          artifact_id,
          canonical_url,
          retrieved_at,
          content_type: response?.headers?.get?.("content-type") || null,
          bytes: null,
          ingest_status: "failed",
          error_reason: `HTTP_${response?.status ?? "ERROR"}`,
          source_id
        });
      }
      const buffer = await response.arrayBuffer();
      const contentType = response.headers?.get?.("content-type") || "application/octet-stream";
      return await this.ingestArtifact({
        artifact_id,
        canonical_url,
        retrieved_at,
        content_type: contentType,
        bytes: new Uint8Array(buffer),
        ingest_status: "ok",
        source_id
      });
    } catch (err) {
      return await this.ingestArtifact({
        artifact_id,
        canonical_url,
        retrieved_at,
        content_type: null,
        bytes: null,
        ingest_status: "failed",
        error_reason: err?.message || "FETCH_FAILED",
        source_id
      });
    }
  }

  /**
   * Add a claim node.
   * - Links any valid supporting artifacts (ingest_status = 'ok' with a real 64-hex sha256).
   * - If no valid supporting artifact is linked, stores the claim explicitly as a named gap (status = 'named_gap', gap_name non-null).
   * - Never hides an ungrounded claim and never links a failed/unhashed artifact as valid support.
   */
  async addClaim({
    claim_id,
    statement,
    artifact_ids = [],
    gap_name = null,
    cluster_ids = [],
    excerpt = null,
    created_at = new Date().toISOString()
  }) {
    if (!claim_id || typeof claim_id !== "string") {
      throw new TypeError("claim_id is required");
    }
    if (!statement || typeof statement !== "string" || !statement.trim()) {
      throw new TypeError("claim statement is required");
    }

    const effectiveGapName = (gap_name && gap_name.trim()) || `ungrounded_claim:${claim_id}`;

    let finalClaim;
    await this.runTransaction(async () => {
      // Insert initially as named_gap; valid artifact_supports_claim edges promote it via SQLite trigger.
      this.db.run(
        `INSERT INTO claims (claim_id, statement, status, gap_name, created_at)
         VALUES (?, ?, 'named_gap', ?, ?)
         ON CONFLICT(claim_id) DO UPDATE SET
           statement = excluded.statement`,
        [claim_id, statement.trim(), effectiveGapName, created_at]
      );

      for (const artifactId of artifact_ids || []) {
        const stmt = this.db.prepare(
          `SELECT ingest_status, sha256 FROM artifacts WHERE artifact_id = ?`
        );
        try {
          stmt.bind([artifactId]);
          if (stmt.step()) {
            const row = stmt.getAsObject();
            if (row.ingest_status === "ok" && typeof row.sha256 === "string" && row.sha256.length === 64) {
              this.db.run(
                `INSERT OR IGNORE INTO artifact_supports_claim (artifact_id, claim_id, excerpt, created_at)
                 VALUES (?, ?, ?, ?)`,
                [artifactId, claim_id, excerpt, created_at]
              );
            }
          }
        } finally {
          stmt.free();
        }
      }

      for (const clusterId of cluster_ids || []) {
        this.db.run(
          `INSERT OR IGNORE INTO claim_belongs_to_cluster (claim_id, cluster_id, created_at)
           VALUES (?, ?, ?)`,
          [claim_id, clusterId, created_at]
        );
      }

      const readStmt = this.db.prepare(
        `SELECT claim_id, statement, status, gap_name, created_at FROM claims WHERE claim_id = ?`
      );
      try {
        readStmt.bind([claim_id]);
        readStmt.step();
        finalClaim = readStmt.getAsObject();
      } finally {
        readStmt.free();
      }
    });

    return finalClaim;
  }

  async linkArtifactSupportsClaim({ artifact_id, claim_id, excerpt = null, created_at = new Date().toISOString() }) {
    this.db.run(
      `INSERT OR IGNORE INTO artifact_supports_claim (artifact_id, claim_id, excerpt, created_at)
       VALUES (?, ?, ?, ?)`,
      [artifact_id, claim_id, excerpt, created_at]
    );
    await this._maybePersist();
  }

  async linkClaimBelongsToCluster({ claim_id, cluster_id, created_at = new Date().toISOString() }) {
    this.db.run(
      `INSERT OR IGNORE INTO claim_belongs_to_cluster (claim_id, cluster_id, created_at)
       VALUES (?, ?, ?)`,
      [claim_id, cluster_id, created_at]
    );
    await this._maybePersist();
  }

  async linkArtifactPublishedBySource({ artifact_id, source_id, created_at = new Date().toISOString() }) {
    this.db.run(
      `INSERT OR IGNORE INTO artifact_published_by_source (artifact_id, source_id, created_at)
       VALUES (?, ?, ?)`,
      [artifact_id, source_id, created_at]
    );
    await this._maybePersist();
  }
}
