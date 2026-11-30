import test from "node:test";
import assert from "node:assert/strict";
import path from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { VeritasStore } from "../src/storage.mjs";
import { VeritasQueryEngine, QUERY_ENGINE_TOOLS } from "../src/query-engine.mjs";
import { startLocalApiServer } from "../src/local-api.mjs";
import { GatewayClient } from "../src/gateway/gateway-client.mjs";
import { encodeNativeMessage, NativeMessageDecoder } from "../src/gateway/native-messaging.mjs";
import { ExtensionGatewayBridge } from "../extension/background/gateway-bridge.mjs";

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

async function buildSampleStore() {
  const store = await VeritasStore.open();
  await store.upsertSource({
    source_id: "src-arch-1",
    name: "National Security Archive",
    canonical_uri: "https://nsarchive.gwu.edu",
    source_type: "archive"
  });
  await store.upsertCluster({
    cluster_id: "clu-primary",
    name: "Primary Empirical Records",
    description: "Declassified records backed by SHA-256 verified bytes."
  });
  await store.ingestArtifact({
    artifact_id: "art-doc-1",
    canonical_url: "https://nsarchive.gwu.edu/doc/132.txt",
    content_type: "text/plain",
    bytes: new TextEncoder().encode("Declassified primary telemetry and cryptologic record #132."),
    source_id: "src-arch-1"
  });
  await store.ingestArtifact({
    artifact_id: "art-doc-failed",
    canonical_url: "https://nsarchive.gwu.edu/doc/unavailable.pdf",
    bytes: null,
    ingest_status: "failed",
    error_reason: "HTTP_404"
  });
  await store.addClaim({
    claim_id: "clm-supported-1",
    statement: "Record #132 exists with cryptographically verified bytes.",
    artifact_ids: ["art-doc-1"],
    cluster_ids: ["clu-primary"]
  });
  await store.addClaim({
    claim_id: "clm-gap-1",
    statement: "Secondary witness statement pending archival scan.",
    gap_name: "awaiting_primary_archival_scan",
    cluster_ids: ["clu-primary"]
  });
  return store;
}

test("Front Door B enforces localhost-only binding and read-only HTTP methods", async () => {
  const store = await buildSampleStore();
  const engine = new VeritasQueryEngine(store);

  await assert.rejects(
    () => startLocalApiServer(engine, { host: "0.0.0.0", port: 0 }),
    /localhost only/i
  );
  assert.throws(
    () => new GatewayClient("http://192.168.1.50:19471"),
    /localhost/i
  );

  const api = await startLocalApiServer(engine, { host: "127.0.0.1", port: 0 });
  try {
    assert.equal(api.host, "127.0.0.1");

    for (const verb of ["PUT", "PATCH", "DELETE"]) {
      const res = await fetch(`${api.baseUrl}/query`, { method: verb });
      assert.equal(res.status, 405, `Expected 405 for ${verb}`);
      const body = await res.json();
      assert.equal(body.ok, false);
      assert.equal(body.reason_code, "METHOD_NOT_ALLOWED");
    }

    // DNS-rebinding defense: reject non-localhost Host headers with 403 FORBIDDEN_HOST.
    const rebindResp = await new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: "127.0.0.1",
          port: api.port,
          path: "/gaps",
          method: "GET",
          headers: { Host: "evil.attacker.example:19471" }
        },
        (res) => {
          let data = "";
          res.on("data", (chunk) => { data += chunk; });
          res.on("end", () => resolve({ status: res.statusCode, body: JSON.parse(data) }));
        }
      );
      req.on("error", reject);
      req.end();
    });
    assert.equal(rebindResp.status, 403);
    assert.equal(rebindResp.body.reason_code, "FORBIDDEN_HOST");
  } finally {
    await api.close();
    store.close();
  }
});

test("End-to-end Chrome Native Messaging gateway: MCP (Front Door A) and Plain Local API (Front Door B) return identical results", async () => {
  const store = await buildSampleStore();
  const engine = new VeritasQueryEngine(store);
  const extensionBridge = new ExtensionGatewayBridge({ store, engine });

  // Verify external native messaging rejects write attempts.
  const deniedWrite = await extensionBridge.handleNativeMessage({
    type: "query_request",
    id: "write-probe",
    method: "ingest_artifact",
    params: {}
  });
  assert.equal(deniedWrite.result.ok, false);
  assert.equal(deniedWrite.result.reason_code, "METHOD_NOT_ALLOWED");

  // Spawn real companion native-host process on an ephemeral localhost port.
  const hostProc = spawn(
    process.execPath,
    [path.join(rootDir, "src", "gateway", "native-host.mjs")],
    {
      env: { ...process.env, VERITAS_GATEWAY_PORT: "0" },
      stdio: ["pipe", "pipe", "pipe"]
    }
  );

  let hostStderr = "";
  hostProc.stderr.on("data", (chunk) => {
    hostStderr += chunk.toString("utf8");
  });

  // Wire the spawned native host's stdout/stdin to our ExtensionGatewayBridge using real 4-byte LE framing.
  let resolveReady;
  const readyPromise = new Promise((resolve) => {
    resolveReady = resolve;
  });

  const decoder = new NativeMessageDecoder(async (msg) => {
    const reply = await extensionBridge.handleNativeMessage(msg);
    if (msg.type === "gateway_ready") {
      resolveReady(msg);
    }
    if (reply) {
      hostProc.stdin.write(encodeNativeMessage(reply));
    }
  });
  hostProc.stdout.on("data", (chunk) => decoder.push(chunk));

  const readyMsg = await readyPromise;
  assert.equal(readyMsg.host, "127.0.0.1");
  assert.ok(Number.isInteger(readyMsg.port) && readyMsg.port > 0);
  const baseUrl = readyMsg.base_url;

  // Connect real MCP Client over stdio to Front Door A (src/mcp-server.mjs) pointing at the companion gateway.
  const mcpTransport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(rootDir, "src", "mcp-server.mjs")],
    env: { ...process.env, VERITAS_GATEWAY_URL: baseUrl }
  });
  const mcpClient = new Client({ name: "veritas-test-client", version: "1.0.0" });

  try {
    await mcpClient.connect(mcpTransport);

    // 1. Tool names and schemas must match what VeritasQueryEngine actually supports.
    const listed = await mcpClient.listTools();
    assert.deepEqual(
      listed.tools.map((t) => t.name),
      QUERY_ENGINE_TOOLS.map((t) => t.name)
    );
    for (let i = 0; i < QUERY_ENGINE_TOOLS.length; i++) {
      assert.deepEqual(listed.tools[i].inputSchema, QUERY_ENGINE_TOOLS[i].inputSchema);
    }

    const callMcp = async (name, args) => {
      const resp = await mcpClient.callTool({ name, arguments: args });
      return JSON.parse(resp.content[0].text);
    };

    // 2. Identical results for structured graph query (depth = 2).
    const graphQuery = {
      node_type: "claim",
      filters: { cluster_id: "clu-primary" },
      depth: 2
    };
    const mcpGraph = await callMcp("veritas_query", graphQuery);
    const apiGraphRes = await fetch(`${baseUrl}/query`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(graphQuery)
    });
    const apiGraph = await apiGraphRes.json();
    assert.equal(apiGraphRes.status, 200);
    assert.deepStrictEqual(mcpGraph, apiGraph);
    assert.equal(mcpGraph.count, 2);
    assert.equal(mcpGraph.named_gaps.length, 1);
    assert.equal(mcpGraph.named_gaps[0].gap_name, "awaiting_primary_archival_scan");

    // GET /query must also match identically.
    const getQueryUrl = new URL(`${baseUrl}/query`);
    getQueryUrl.searchParams.set("node_type", "claim");
    getQueryUrl.searchParams.set("filters", JSON.stringify({ cluster_id: "clu-primary" }));
    getQueryUrl.searchParams.set("depth", "2");
    const apiGetGraph = await (await fetch(getQueryUrl)).json();
    assert.deepStrictEqual(mcpGraph, apiGetGraph);

    // 3. Identical results for arbitrary query with zero matches.
    const emptyQuery = {
      node_type: "artifact",
      filters: { text: "does-not-exist-anywhere-99999" },
      depth: 1
    };
    const mcpEmpty = await callMcp("veritas_query", emptyQuery);
    const apiEmpty = await (
      await fetch(`${baseUrl}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(emptyQuery)
      })
    ).json();
    assert.deepStrictEqual(mcpEmpty, apiEmpty);
    assert.deepEqual(mcpEmpty.results, []);
    assert.equal(mcpEmpty.reason_code, "NO_MATCHING_NODES");

    // 4. Identical results for named gaps endpoint/tool.
    const mcpGaps = await callMcp("veritas_list_gaps", { cluster_id: "clu-primary" });
    const apiGaps = await (await fetch(`${baseUrl}/gaps?cluster_id=clu-primary`)).json();
    assert.deepStrictEqual(mcpGaps, apiGaps);
    assert.equal(mcpGaps.count, 1);
    assert.equal(mcpGaps.results[0].node.claim_id, "clm-gap-1");

    // 5. Identical results for artifact SHA-256 verification (valid, missing, and empty artifact_id).
    const mcpVerify = await callMcp("veritas_verify_artifact", { artifact_id: "art-doc-1" });
    const apiVerify = await (await fetch(`${baseUrl}/artifacts/art-doc-1/verify`)).json();
    assert.deepStrictEqual(mcpVerify, apiVerify);
    assert.equal(mcpVerify.verified, true);
    assert.equal(mcpVerify.reason_code, "VERIFIED");

    const mcpVerifyMissing = await callMcp("veritas_verify_artifact", { artifact_id: "does-not-exist" });
    const apiVerifyMissing = await (await fetch(`${baseUrl}/artifacts/does-not-exist/verify`)).json();
    assert.deepStrictEqual(mcpVerifyMissing, apiVerifyMissing);
    assert.equal(mcpVerifyMissing.reason_code, "ARTIFACT_NOT_FOUND");

    const mcpVerifyEmpty = await callMcp("veritas_verify_artifact", { artifact_id: "" });
    const apiVerifyEmpty = await (await fetch(`${baseUrl}/artifacts//verify`)).json();
    assert.deepStrictEqual(mcpVerifyEmpty, apiVerifyEmpty);
    assert.equal(mcpVerifyEmpty.ok, false);
    assert.equal(mcpVerifyEmpty.reason_code, "INVALID_ARTIFACT_ID");

    // 6. Identical results on validation error (invalid filter).
    const badQuery = { node_type: "claim", filters: { unknown_key: "x" } };
    const mcpBad = await callMcp("veritas_query", badQuery);
    const apiBad = await (
      await fetch(`${baseUrl}/query`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(badQuery)
      })
    ).json();
    assert.deepStrictEqual(mcpBad, apiBad);
    assert.equal(mcpBad.ok, false);
    assert.equal(mcpBad.reason_code, "INVALID_FILTER");

    assert.equal(hostStderr, "", `Unexpected native-host stderr: ${hostStderr}`);
  } finally {
    await mcpClient.close();
    hostProc.stdin.end();
    await new Promise((resolve) => hostProc.once("exit", resolve));
    store.close();
  }
});
