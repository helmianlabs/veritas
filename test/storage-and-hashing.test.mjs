import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { VeritasStore } from "../src/storage.mjs";
import { VeritasQueryEngine } from "../src/query-engine.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

function createFakeChromeStorageLocal() {
  const map = new Map();
  return {
    _map: map,
    async get(keys) {
      if (keys === null || keys === undefined) {
        return Object.fromEntries(map.entries());
      }
      const list = Array.isArray(keys) ? keys : typeof keys === "string" ? [keys] : Object.keys(keys);
      const out = {};
      for (const k of list) {
        if (map.has(k)) {
          out[k] = map.get(k);
        }
      }
      return out;
    },
    async set(items) {
      for (const [k, v] of Object.entries(items)) {
        map.set(k, v);
      }
    },
    async remove(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      for (const k of list) {
        map.delete(k);
      }
    }
  };
}

function independentSha256(bytes) {
  return crypto.createHash("sha256").update(Buffer.from(bytes)).digest("hex");
}

test("SQLite-WASM storage: independent SHA-256 recomputation over every stored artifact byte array", async () => {
  const storageArea = createFakeChromeStorageLocal();
  const store = await VeritasStore.open({ storageArea });

  const payloads = [
    {
      artifact_id: "art-text-1",
      canonical_url: "https://archives.example.org/statutes/38-stat-251.txt",
      content_type: "text/plain; charset=utf-8",
      bytes: new TextEncoder().encode("An Act To provide for the establishment of Federal reserve banks.")
    },
    {
      artifact_id: "art-bin-2",
      local_path: "/local/archive/telemetry-frame.bin",
      content_type: "application/octet-stream",
      bytes: Uint8Array.from([0x00, 0xff, 0x10, 0x20, 0xde, 0xad, 0xbe, 0xef, 0x42])
    },
    {
      artifact_id: "art-empty-3",
      local_path: "/local/archive/zero-byte-file.dat",
      content_type: "application/octet-stream",
      bytes: new Uint8Array(0)
    }
  ];

  for (const item of payloads) {
    const saved = await store.ingestArtifact(item);
    assert.equal(saved.ingest_status, "ok");
    assert.equal(saved.byte_length, item.bytes.byteLength);
    assert.equal(saved.sha256, independentSha256(item.bytes));
  }

  // Independent recomputation directly over SQLite stored raw_bytes column for EVERY row.
  const stmt = store.db.prepare(
    "SELECT artifact_id, byte_length, sha256, raw_bytes, ingest_status FROM artifacts WHERE ingest_status = 'ok'"
  );
  let checked = 0;
  try {
    while (stmt.step()) {
      const row = stmt.getAsObject();
      assert.ok(row.raw_bytes instanceof Uint8Array, "raw_bytes must be stored as BLOB Uint8Array");
      assert.equal(row.raw_bytes.byteLength, row.byte_length);
      const recomputed = independentSha256(row.raw_bytes);
      assert.equal(row.sha256, recomputed, `sha256 mismatch for ${row.artifact_id}`);
      checked++;
    }
  } finally {
    stmt.free();
  }
  assert.equal(checked, payloads.length);

  // Also verify via QueryEngine.verifyArtifact
  const engine = new VeritasQueryEngine(store);
  for (const item of payloads) {
    const verification = await engine.verifyArtifact(item.artifact_id);
    assert.equal(verification.verified, true);
    assert.equal(verification.reason_code, "VERIFIED");
    assert.equal(verification.stored_sha256, independentSha256(item.bytes));
    assert.equal(verification.computed_sha256, verification.stored_sha256);
  }

  store.close();
});

test("Failed byte retrieval stores sha256 = NULL and ingest_status = 'failed' (never a synthetic digest)", async () => {
  const store = await VeritasStore.open();

  const httpFail = await store.fetchAndIngestArtifact({
    artifact_id: "art-http-404",
    canonical_url: "https://archives.example.org/missing.pdf",
    fetcher: async () => ({
      ok: false,
      status: 404,
      headers: { get: () => "text/html" }
    })
  });
  assert.equal(httpFail.ingest_status, "failed");
  assert.equal(httpFail.sha256, null);
  assert.equal(httpFail.byte_length, null);
  assert.equal(httpFail.error_reason, "HTTP_404");

  const netFail = await store.fetchAndIngestArtifact({
    artifact_id: "art-net-err",
    canonical_url: "https://unreachable.example.invalid/doc",
    fetcher: async () => {
      throw new Error("ECONNREFUSED");
    }
  });
  assert.equal(netFail.ingest_status, "failed");
  assert.equal(netFail.sha256, null);
  assert.equal(netFail.byte_length, null);
  assert.equal(netFail.error_reason, "ECONNREFUSED");

  // SQLite CHECK constraints must reject synthetic digests on failed rows or missing hashes on ok rows.
  assert.throws(() => {
    store.db.run(
      `INSERT INTO artifacts (artifact_id, canonical_url, retrieved_at, content_type, byte_length, sha256, raw_bytes, ingest_status)
       VALUES ('bad-synth', 'https://example.org/x', '2026-11-30T00:00:00Z', 'text/plain', NULL,
               'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', NULL, 'failed')`
    );
  });

  assert.throws(() => {
    store.db.run(
      `INSERT INTO artifacts (artifact_id, canonical_url, retrieved_at, content_type, byte_length, sha256, raw_bytes, ingest_status)
       VALUES ('bad-null-ok', 'https://example.org/y', '2026-11-30T00:00:00Z', 'text/plain', 3, NULL, X'616263', 'ok')`
    );
  });

  const engine = new VeritasQueryEngine(store);
  const verifyFail = await engine.verifyArtifact("art-http-404");
  assert.equal(verifyFail.verified, false);
  assert.equal(verifyFail.stored_sha256, null);
  assert.equal(verifyFail.computed_sha256, null);
  assert.equal(verifyFail.reason_code, "INGEST_FAILED_NO_BYTES");

  store.close();
});

test("SQLite-WASM database persists cleanly to extension storage and reloads identically", async () => {
  const storageArea = createFakeChromeStorageLocal();
  const store1 = await VeritasStore.open({ storageArea, autoPersist: true });

  await store1.upsertSource({
    source_id: "src-nara",
    name: "National Archives",
    canonical_uri: "https://www.archives.gov",
    source_type: "archive"
  });
  const bytes = new TextEncoder().encode("Primary archival record content bytes.");
  const expectedHash = independentSha256(bytes);

  await store1.ingestArtifact({
    artifact_id: "art-persist-1",
    canonical_url: "https://www.archives.gov/record/1",
    content_type: "text/plain",
    bytes,
    source_id: "src-nara"
  });
  await store1.addClaim({
    claim_id: "clm-persist-1",
    statement: "Record 1 was archived with verified bytes.",
    artifact_ids: ["art-persist-1"]
  });

  store1.close();
  assert.ok(storageArea._map.has("veritas_sqlite_db:meta"), "Expected persisted metadata in extension storage");
  assert.ok(storageArea._map.has("veritas_sqlite_db:chunk:0"), "Expected persisted SQLite chunk in extension storage");

  // Reopen fresh SQLite-WASM instance solely from extension storage.
  const store2 = await VeritasStore.open({ storageArea, autoPersist: true });
  const engine2 = new VeritasQueryEngine(store2);

  const res = await engine2.query({
    node_type: "claim",
    filters: { claim_id: "clm-persist-1" },
    depth: 2
  });
  assert.equal(res.ok, true);
  assert.equal(res.count, 1);
  assert.equal(res.results[0].node.status, "supported");
  assert.equal(res.results[0].evidence_chain.nodes.artifacts[0].sha256, expectedHash);
  assert.equal(res.results[0].evidence_chain.nodes.sources[0].source_id, "src-nara");

  const verified = await engine2.verifyArtifact("art-persist-1");
  assert.equal(verified.verified, true);
  assert.equal(verified.computed_sha256, expectedHash);

  // Tampering raw_bytes in SQLite must be detected as HASH_MISMATCH by verifyArtifact.
  const tamperedBytes = new TextEncoder().encode("Tampered primary archival record bytes");
  assert.equal(tamperedBytes.byteLength, bytes.byteLength);
  store2.db.run("UPDATE artifacts SET raw_bytes = ? WHERE artifact_id = ?", [tamperedBytes, "art-persist-1"]);
  const tamperedCheck = await engine2.verifyArtifact("art-persist-1");
  assert.equal(tamperedCheck.verified, false);
  assert.equal(tamperedCheck.reason_code, "HASH_MISMATCH");
  assert.equal(tamperedCheck.stored_sha256, expectedHash);
  assert.equal(tamperedCheck.computed_sha256, independentSha256(tamperedBytes));

  store2.close();
});

test("Bundled browser extension SQLite-WASM assets load from local wasmBinary", async () => {
  const wasmPath = path.join(rootDir, "extension", "vendor", "sql-wasm-browser.wasm");
  const wrapperPath = path.join(rootDir, "extension", "vendor", "sql-wasm-browser.mjs");
  assert.ok(fs.existsSync(wasmPath), "Run npm run bundle:extension before tests: missing sql-wasm-browser.wasm");
  assert.ok(fs.existsSync(wrapperPath), "Run npm run bundle:extension before tests: missing sql-wasm-browser.mjs");

  const { default: initSqlJsBrowser } = await import(pathToFileURL(wrapperPath).href);
  const wasmBinary = fs.readFileSync(wasmPath);

  const store = await VeritasStore.open({
    initSqlJs: initSqlJsBrowser,
    sqlJsConfig: { wasmBinary }
  });
  const bytes = new TextEncoder().encode("browser wasm build test");
  const art = await store.ingestArtifact({
    artifact_id: "art-browser-wasm",
    local_path: "/ext/test.txt",
    content_type: "text/plain",
    bytes
  });
  assert.equal(art.sha256, independentSha256(bytes));
  store.close();
});
