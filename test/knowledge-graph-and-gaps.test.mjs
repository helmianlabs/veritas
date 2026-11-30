import test from "node:test";
import assert from "node:assert/strict";
import { VeritasStore } from "../src/storage.mjs";
import { VeritasQueryEngine } from "../src/query-engine.mjs";

test("Arbitrary query with no matching data returns empty list with reason_code, never fabricated fallback", async () => {
  const store = await VeritasStore.open();
  const engine = new VeritasQueryEngine(store);

  // 1. Empty store returns EMPTY_STORE and empty results list.
  const emptyStoreRes = await engine.query({
    node_type: "claim",
    filters: { text: "nonexistent-topic-xyz-999" },
    depth: 2
  });
  assert.equal(emptyStoreRes.ok, true);
  assert.deepEqual(emptyStoreRes.results, []);
  assert.equal(emptyStoreRes.total_matches, 0);
  assert.equal(emptyStoreRes.count, 0);
  assert.equal(emptyStoreRes.reason_code, "EMPTY_STORE");

  // 2. Populate store with real data, then run an unrelated query -> NO_MATCHING_NODES, empty results.
  const art = await store.ingestArtifact({
    artifact_id: "art-1",
    canonical_url: "https://example.org/doc1",
    content_type: "text/plain",
    bytes: new TextEncoder().encode("Actual primary text about maritime records.")
  });
  await store.addClaim({
    claim_id: "clm-1",
    statement: "Maritime record confirms vessel departure.",
    artifact_ids: [art.artifact_id]
  });

  const noMatchRes = await engine.query({
    node_type: "claim",
    filters: { text: "completely-unrelated-query-that-matches-nothing" },
    depth: 2
  });
  assert.equal(noMatchRes.ok, true);
  assert.deepEqual(noMatchRes.results, []);
  assert.equal(noMatchRes.total_matches, 0);
  assert.equal(noMatchRes.count, 0);
  assert.equal(noMatchRes.reason_code, "NO_MATCHING_NODES");

  store.close();
});

test("Claim with no artifact (or only failed artifact) is stored and returned as a named gap, never hidden", async () => {
  const store = await VeritasStore.open();
  const engine = new VeritasQueryEngine(store);

  await store.upsertCluster({
    cluster_id: "clu-empirical",
    name: "Primary Empirical Records",
    description: "Direct empirical records with verifiable bytes."
  });

  // Claim with NO artifact at all -> named gap.
  const orphanClaim = await store.addClaim({
    claim_id: "clm-no-artifact",
    statement: "Unverified assertion lacking primary archival bytes.",
    gap_name: "missing_primary_archival_record",
    cluster_ids: ["clu-empirical"]
  });
  assert.equal(orphanClaim.status, "named_gap");
  assert.equal(orphanClaim.gap_name, "missing_primary_archival_record");

  // Failed artifact (sha256 = NULL) cannot support a claim.
  await store.ingestArtifact({
    artifact_id: "art-failed-1",
    canonical_url: "https://example.org/broken-link",
    bytes: null,
    ingest_status: "failed",
    error_reason: "HTTP_503"
  });

  const failedArtClaim = await store.addClaim({
    claim_id: "clm-failed-artifact",
    statement: "Assertion referencing an unavailable URL.",
    artifact_ids: ["art-failed-1"],
    gap_name: "source_fetch_failed_503",
    cluster_ids: ["clu-empirical"]
  });
  assert.equal(failedArtClaim.status, "named_gap");
  assert.equal(failedArtClaim.gap_name, "source_fetch_failed_503");

  // Direct link of a failed artifact into artifact_supports_claim must be rejected by SQLite trigger.
  assert.throws(
    () => {
      store.db.run(
        `INSERT INTO artifact_supports_claim (artifact_id, claim_id, created_at)
         VALUES ('art-failed-1', 'clm-failed-artifact', '2026-11-30T00:00:00Z')`
      );
    },
    /ARTIFACT_MISSING_REAL_SHA256/
  );

  // Direct insertion of a 'supported' claim without any artifact must be rejected by SQLite trigger.
  assert.throws(
    () => {
      store.db.run(
        `INSERT INTO claims (claim_id, statement, status, gap_name, created_at)
         VALUES ('clm-illegal', 'Fake supported claim', 'supported', NULL, '2026-11-30T00:00:00Z')`
      );
    },
    /CLAIM_REQUIRES_ARTIFACT_WITH_SHA256/
  );

  // Querying claims returns both named gaps visibly with is_gap=true and named_gaps summary.
  const gapQuery = await engine.listNamedGaps();
  assert.equal(gapQuery.ok, true);
  assert.equal(gapQuery.count, 2);
  assert.equal(gapQuery.named_gaps.length, 2);
  assert.deepEqual(
    gapQuery.named_gaps.map((g) => ({ claim_id: g.claim_id, gap_name: g.gap_name })),
    [
      { claim_id: "clm-failed-artifact", gap_name: "source_fetch_failed_503" },
      { claim_id: "clm-no-artifact", gap_name: "missing_primary_archival_record" }
    ]
  );

  // Querying the cluster also surfaces the named gaps inside the evidence chain (never hidden).
  const clusterQuery = await engine.query({
    node_type: "cluster",
    filters: { cluster_id: "clu-empirical" },
    depth: 1
  });
  assert.equal(clusterQuery.count, 1);
  assert.equal(clusterQuery.results[0].evidence_chain.named_gaps.length, 2);

  store.close();
});

test("Knowledge graph nodes (artifact, claim, source, cluster) and edges traverse deterministically by depth", async () => {
  const store = await VeritasStore.open();
  const engine = new VeritasQueryEngine(store);

  await store.upsertSource({
    source_id: "src-congress",
    name: "US Statutes at Large",
    canonical_uri: "https://uscode.house.gov",
    source_type: "statute"
  });
  await store.upsertCluster({
    cluster_id: "clu-statutory",
    name: "Statutory Record",
    description: "Enacted statutes and resolutions."
  });
  const art = await store.ingestArtifact({
    artifact_id: "art-statute-1",
    canonical_url: "https://uscode.house.gov/statutes/38-251",
    content_type: "text/plain",
    bytes: new TextEncoder().encode("Public Law 63-43 statutory text."),
    source_id: "src-congress"
  });
  const claim = await store.addClaim({
    claim_id: "clm-statute-1",
    statement: "Public Law 63-43 enacted on December 23, 1913.",
    artifact_ids: [art.artifact_id],
    cluster_ids: ["clu-statutory"],
    excerpt: "Public Law 63-43"
  });
  assert.equal(claim.status, "supported");
  assert.equal(claim.gap_name, null);

  // depth = 0 -> only matched node, no traversed edges.
  const d0 = await engine.query({
    node_type: "source",
    filters: { source_id: "src-congress" },
    depth: 0
  });
  assert.equal(d0.results[0].evidence_chain.edges.length, 0);
  assert.equal(d0.results[0].evidence_chain.nodes.artifacts.length, 0);

  // depth = 1 -> source -> artifact (published_by)
  const d1 = await engine.query({
    node_type: "source",
    filters: { source_id: "src-congress" },
    depth: 1
  });
  assert.equal(d1.results[0].evidence_chain.nodes.artifacts.length, 1);
  assert.equal(d1.results[0].evidence_chain.nodes.claims.length, 0);
  assert.deepEqual(
    d1.results[0].evidence_chain.edges.map((e) => e.type),
    ["published_by"]
  );

  // depth = 3 -> source -> artifact -> claim -> cluster (all 3 canonical edge types)
  const d3 = await engine.query({
    node_type: "source",
    filters: { source_id: "src-congress" },
    depth: 3
  });
  const chain = d3.results[0].evidence_chain;
  assert.equal(chain.nodes.sources.length, 1);
  assert.equal(chain.nodes.artifacts.length, 1);
  assert.equal(chain.nodes.claims.length, 1);
  assert.equal(chain.nodes.clusters.length, 1);
  assert.equal(chain.verified_artifact_count, 1);
  assert.deepEqual(chain.named_gaps, []);
  assert.deepEqual(
    chain.edges.map((e) => e.type).sort(),
    ["belongs_to", "published_by", "supports"]
  );

  // If the supporting artifact later transitions to failed ingest, the claim automatically demotes to named_gap.
  await store.ingestArtifact({
    artifact_id: "art-statute-1",
    canonical_url: "https://uscode.house.gov/statutes/38-251",
    bytes: null,
    ingest_status: "failed",
    error_reason: "REDACTION_OR_UNAVAILABLE"
  });
  const afterFail = await engine.query({
    node_type: "claim",
    filters: { claim_id: "clm-statute-1" },
    depth: 1
  });
  assert.equal(afterFail.results[0].node.status, "named_gap");
  assert.equal(afterFail.results[0].node.gap_name, "ungrounded_claim:clm-statute-1");
  assert.equal(afterFail.named_gaps.length, 1);

  store.close();
});

test("Query validation rejects invalid node_type, unknown filter, or out-of-range depth deterministically", async () => {
  const store = await VeritasStore.open();
  const engine = new VeritasQueryEngine(store);

  const badNode = await engine.query({ node_type: "invalid_type" });
  assert.equal(badNode.ok, false);
  assert.equal(badNode.reason_code, "INVALID_NODE_TYPE");
  assert.deepEqual(badNode.results, []);

  const badFilter = await engine.query({ node_type: "claim", filters: { bogus_field: "x" } });
  assert.equal(badFilter.ok, false);
  assert.equal(badFilter.reason_code, "INVALID_FILTER");
  assert.deepEqual(badFilter.results, []);

  const badDepth = await engine.query({ node_type: "claim", depth: 99 });
  assert.equal(badDepth.ok, false);
  assert.equal(badDepth.reason_code, "INVALID_DEPTH");
  assert.deepEqual(badDepth.results, []);

  const badIsGap = await engine.query({ node_type: "claim", filters: { is_gap: "false" } });
  assert.equal(badIsGap.ok, false);
  assert.equal(badIsGap.reason_code, "INVALID_FILTER");
  assert.deepEqual(badIsGap.results, []);

  // Verify QueryEngine makes zero network calls (even if globalThis.fetch throws).
  const origFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error("NETWORK_CALL_FORBIDDEN_IN_QUERY_ENGINE");
  };
  try {
    const res = await engine.query({ node_type: "artifact", filters: {}, depth: 1 });
    assert.equal(res.ok, true);
    assert.equal(res.reason_code, "EMPTY_STORE");
  } finally {
    globalThis.fetch = origFetch;
  }

  // Verify deleting a supporting artifact cascades and demotes its claim back to named_gap.
  await store.ingestArtifact({
    artifact_id: "art-del-1",
    canonical_url: "https://example.org/del-1",
    bytes: new TextEncoder().encode("ephemeral bytes")
  });
  const supported = await store.addClaim({
    claim_id: "clm-del-1",
    statement: "Claim supported until artifact deletion.",
    artifact_ids: ["art-del-1"]
  });
  assert.equal(supported.status, "supported");
  store.db.run("DELETE FROM artifacts WHERE artifact_id = ?", ["art-del-1"]);
  const afterDelete = await engine.query({ node_type: "claim", filters: { claim_id: "clm-del-1" }, depth: 1 });
  assert.equal(afterDelete.results[0].node.status, "named_gap");
  assert.equal(afterDelete.results[0].node.gap_name, "ungrounded_claim:clm-del-1");

  store.close();
});
