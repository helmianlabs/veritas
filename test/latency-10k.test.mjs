import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import { performance } from "node:perf_hooks";
import { VeritasStore } from "../src/storage.mjs";
import { VeritasQueryEngine } from "../src/query-engine.mjs";

const ARTIFACT_COUNT = 10000;

function percentile(sorted, p) {
  const idx = Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length));
  return sorted[idx];
}

test("Latency and full SHA-256 integrity verification on a 10,000-artifact SQLite-WASM store", async (t) => {
  const store = await VeritasStore.open({ autoPersist: false });
  const now = "2026-11-30T12:00:00.000Z";

  const populateStart = performance.now();
  await store.runTransaction(async () => {
    for (let s = 0; s < 20; s++) {
      store.db.run(
        `INSERT INTO sources (source_id, name, canonical_uri, source_type, created_at)
         VALUES (?, ?, ?, 'archive', ?)`,
        [`src-${s}`, `Archive Source ${s}`, `https://archive-${s}.example.org`, now]
      );
    }
    for (let c = 0; c < 10; c++) {
      store.db.run(
        `INSERT INTO clusters (cluster_id, name, description, created_at)
         VALUES (?, ?, ?, ?)`,
        [`clu-${c}`, `Cluster ${c}`, `Deterministic evidence cluster ${c}`, now]
      );
    }

    const insertArt = store.db.prepare(
      `INSERT INTO artifacts (
         artifact_id, canonical_url, local_path, retrieved_at,
         content_type, byte_length, sha256, raw_bytes, ingest_status, error_reason
       ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, 'ok', NULL)`
    );
    const insertPub = store.db.prepare(
      `INSERT INTO artifact_published_by_source (artifact_id, source_id, created_at)
       VALUES (?, ?, ?)`
    );

    try {
      for (let i = 0; i < ARTIFACT_COUNT; i++) {
        const id = `art-${String(i).padStart(5, "0")}`;
        const url = `https://archive-${i % 20}.example.org/record/${i}`;
        const contentType = i % 3 === 0 ? "application/pdf" : "text/plain";
        const payload = Buffer.from(`veritas-primary-artifact-record:${i}:source:${i % 20}`, "utf8");
        const sha256 = crypto.createHash("sha256").update(payload).digest("hex");

        insertArt.run([id, url, now, contentType, payload.byteLength, sha256, new Uint8Array(payload)]);
        insertPub.run([id, `src-${i % 20}`, now]);
      }
    } finally {
      insertArt.free();
      insertPub.free();
    }

    // Add 200 supported claims and 50 named gaps linked into clusters.
    for (let i = 0; i < 200; i++) {
      const claimId = `clm-${String(i).padStart(4, "0")}`;
      const artId = `art-${String(i * 50).padStart(5, "0")}`;
      store.db.run(
        `INSERT INTO claims (claim_id, statement, status, gap_name, created_at)
         VALUES (?, ?, 'named_gap', ?, ?)`,
        [claimId, `Verified claim number ${i} backed by ${artId}`, `pending:${claimId}`, now]
      );
      store.db.run(
        `INSERT INTO artifact_supports_claim (artifact_id, claim_id, excerpt, created_at)
         VALUES (?, ?, ?, ?)`,
        [artId, claimId, `excerpt-${i}`, now]
      );
      store.db.run(
        `INSERT INTO claim_belongs_to_cluster (claim_id, cluster_id, created_at)
         VALUES (?, ?, ?)`,
        [claimId, `clu-${i % 10}`, now]
      );
    }

    for (let g = 0; g < 50; g++) {
      const claimId = `clm-gap-${String(g).padStart(3, "0")}`;
      store.db.run(
        `INSERT INTO claims (claim_id, statement, status, gap_name, created_at)
         VALUES (?, ?, 'named_gap', ?, ?)`,
        [claimId, `Ungrounded claim ${g} awaiting archival bytes`, `missing_record_${g}`, now]
      );
      store.db.run(
        `INSERT INTO claim_belongs_to_cluster (claim_id, cluster_id, created_at)
         VALUES (?, ?, ?)`,
        [claimId, `clu-${g % 10}`, now]
      );
    }
  });
  const populateMs = performance.now() - populateStart;

  // Verify ALL 10,000 stored sha256 values against independent recomputation over stored raw_bytes.
  const verifyAllStart = performance.now();
  const stmt = store.db.prepare(
    "SELECT artifact_id, byte_length, sha256, raw_bytes FROM artifacts WHERE ingest_status = 'ok'"
  );
  let verifiedCount = 0;
  let targetSha256 = null;
  try {
    while (stmt.step()) {
      const row = stmt.getAsObject();
      const computed = crypto.createHash("sha256").update(Buffer.from(row.raw_bytes)).digest("hex");
      assert.equal(row.sha256, computed, `SHA-256 mismatch at ${row.artifact_id}`);
      assert.equal(row.raw_bytes.byteLength, row.byte_length);
      if (row.artifact_id === "art-05000") {
        targetSha256 = row.sha256;
      }
      verifiedCount++;
    }
  } finally {
    stmt.free();
  }
  const verifyAllMs = performance.now() - verifyAllStart;
  assert.equal(verifiedCount, ARTIFACT_COUNT);
  assert.ok(targetSha256);

  const engine = new VeritasQueryEngine(store);

  const measure = (runs, fn) => {
    const samples = [];
    let lastResult;
    for (let r = 0; r < runs; r++) {
      const t0 = performance.now();
      lastResult = fn(r);
      samples.push(performance.now() - t0);
    }
    const sorted = [...samples].sort((a, b) => a - b);
    return {
      result: lastResult,
      medianMs: Number(percentile(sorted, 50).toFixed(3)),
      p95Ms: Number(percentile(sorted, 95).toFixed(3)),
      maxMs: Number(sorted[sorted.length - 1].toFixed(3))
    };
  };

  // 1. Indexed artifact_id lookup with depth = 2 evidence chain
  const byId = measure(50, (r) =>
    engine.querySync({
      node_type: "artifact",
      filters: { artifact_id: `art-${String((r * 100) % ARTIFACT_COUNT).padStart(5, "0")}` },
      depth: 2
    })
  );
  assert.equal(byId.result.count, 1);
  assert.equal(byId.result.results[0].evidence_chain.nodes.sources.length, 1);

  // 2. Indexed sha256 lookup with depth = 2 evidence chain
  const bySha = measure(50, () =>
    engine.querySync({
      node_type: "artifact",
      filters: { sha256: targetSha256 },
      depth: 2
    })
  );
  assert.equal(bySha.result.count, 1);
  assert.equal(bySha.result.results[0].node.artifact_id, "art-05000");

  // 3. Indexed canonical_url lookup (7777 % 20 === 17)
  const byUrl = measure(50, () =>
    engine.querySync({
      node_type: "artifact",
      filters: { canonical_url: "https://archive-17.example.org/record/7777" },
      depth: 1
    })
  );
  assert.equal(byUrl.result.count, 1);
  assert.equal(byUrl.result.results[0].node.artifact_id, "art-07777");

  // 4. Filtered paginated scan (content_type = application/pdf, limit = 50, depth = 1)
  const byContentType = measure(25, () =>
    engine.querySync({
      node_type: "artifact",
      filters: { content_type: "application/pdf" },
      depth: 1,
      limit: 50
    })
  );
  assert.equal(byContentType.result.count, 50);
  assert.ok(byContentType.result.total_matches >= 3333);

  // 5. Named-gap query across the 10k store
  const byGaps = measure(25, () => engine.listNamedGapsSync({ limit: 100 }));
  assert.equal(byGaps.result.count, 50);
  assert.equal(byGaps.result.named_gaps.length, 50);

  // 6. Arbitrary no-match query across 10k store
  const noMatch = measure(25, () =>
    engine.querySync({
      node_type: "artifact",
      filters: { canonical_url: "https://does-not-exist.example.invalid/none" },
      depth: 1
    })
  );
  assert.deepEqual(noMatch.result.results, []);
  assert.equal(noMatch.result.reason_code, "NO_MATCHING_NODES");

  // 7. Unindexed substring text scan across all 10,000 artifacts
  const textScan = measure(10, () =>
    engine.querySync({
      node_type: "artifact",
      filters: { text: "/record/9876" },
      depth: 1
    })
  );
  assert.equal(textScan.result.count, 1);
  assert.equal(textScan.result.results[0].node.artifact_id, "art-09876");

  const report = {
    artifact_count: verifiedCount,
    populate_10k_ms: Number(populateMs.toFixed(2)),
    independent_sha256_verify_all_10k_ms: Number(verifyAllMs.toFixed(2)),
    latency_ms: {
      artifact_by_id_depth2: { median: byId.medianMs, p95: byId.p95Ms, max: byId.maxMs },
      artifact_by_sha256_depth2: { median: bySha.medianMs, p95: bySha.p95Ms, max: bySha.maxMs },
      artifact_by_canonical_url_depth1: { median: byUrl.medianMs, p95: byUrl.p95Ms, max: byUrl.maxMs },
      artifact_by_content_type_page50_depth1: { median: byContentType.medianMs, p95: byContentType.p95Ms, max: byContentType.maxMs },
      list_named_gaps_50: { median: byGaps.medianMs, p95: byGaps.p95Ms, max: byGaps.maxMs },
      no_match_indexed_query: { median: noMatch.medianMs, p95: noMatch.p95Ms, max: noMatch.maxMs },
      substring_text_scan_10k: { median: textScan.medianMs, p95: textScan.p95Ms, max: textScan.maxMs }
    }
  };

  t.diagnostic(`LATENCY_REPORT_10K=${JSON.stringify(report)}`);
  console.log(`LATENCY_REPORT_10K=${JSON.stringify(report)}`);

  store.close();
});
