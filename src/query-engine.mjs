/**
 * Veritas Deterministic Query Engine (single shared module).
 *
 * Guarantees:
 *   - Zero network calls.
 *   - Zero AI calls.
 *   - Read-only against SQLite-WASM.
 *   - Structured queries (node_type, filters, depth, limit, offset) returning matching nodes
 *     with their deterministic evidence chain.
 *   - Empty results return results: [] with an explicit reason_code. Never falls back to unrelated data.
 *   - Claims without a supporting artifact having a real sha256 are surfaced explicitly as named gaps.
 */

import { computeSha256Hex } from "./hash.mjs";
import { evaluateClaimEvidence } from "./evidence-evaluator.mjs";

export const VALID_NODE_TYPES = Object.freeze(["artifact", "claim", "source", "cluster"]);
export const MAX_DEPTH = 3;
export const DEFAULT_DEPTH = 1;
export const DEFAULT_LIMIT = 100;
export const MAX_LIMIT = 1000;

export const ALLOWED_FILTERS = Object.freeze({
  artifact: Object.freeze([
    "artifact_id",
    "canonical_url",
    "local_path",
    "content_type",
    "sha256",
    "ingest_status",
    "retrieved_after",
    "retrieved_before",
    "text",
    "source_id",
    "claim_id"
  ]),
  claim: Object.freeze([
    "claim_id",
    "statement",
    "status",
    "gap_name",
    "is_gap",
    "text",
    "cluster_id",
    "artifact_id"
  ]),
  source: Object.freeze([
    "source_id",
    "name",
    "canonical_uri",
    "source_type",
    "text",
    "artifact_id"
  ]),
  cluster: Object.freeze([
    "cluster_id",
    "name",
    "description",
    "text",
    "claim_id"
  ])
});

/**
 * Canonical read-only tool definitions shared by Front Door A (MCP) and Front Door B (Plain Local API).
 */
export const QUERY_ENGINE_TOOLS = Object.freeze([
  {
    name: "veritas_query",
    method: "query",
    description:
      "Execute a deterministic read-only structured query against the local Veritas SQLite knowledge graph. Returns matching nodes with their evidence chain, or an empty list with a reason_code when nothing matches.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        node_type: {
          type: "string",
          enum: [...VALID_NODE_TYPES],
          description: "Target graph node type to query."
        },
        filters: {
          type: "object",
          description:
            "Optional deterministic field filters for the chosen node_type. Supported keys: artifact(artifact_id, canonical_url, local_path, content_type, sha256, ingest_status, retrieved_after, retrieved_before, text, source_id, claim_id); claim(claim_id, statement, status, gap_name, is_gap, text, cluster_id, artifact_id); source(source_id, name, canonical_uri, source_type, text, artifact_id); cluster(cluster_id, name, description, text, claim_id)."
        },
        depth: {
          type: "integer",
          minimum: 0,
          maximum: MAX_DEPTH,
          default: DEFAULT_DEPTH,
          description: "Evidence chain traversal depth (0..3)."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIMIT,
          default: DEFAULT_LIMIT,
          description: "Maximum number of matched nodes to return (1..1000)."
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0,
          description: "Pagination offset."
        }
      },
      required: ["node_type"]
    }
  },
  {
    name: "veritas_list_gaps",
    method: "list_gaps",
    description:
      "List claims stored as named gaps because they have no supporting artifact with a real SHA-256 digest.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        cluster_id: {
          type: "string",
          description: "Optional cluster_id filter."
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: MAX_LIMIT,
          default: DEFAULT_LIMIT
        },
        offset: {
          type: "integer",
          minimum: 0,
          default: 0
        }
      }
    }
  },
  {
    name: "veritas_verify_artifact",
    method: "verify_artifact",
    description:
      "Recompute SHA-256 over an artifact's stored raw bytes in SQLite and verify it matches the stored sha256 column.",
    inputSchema: {
      type: "object",
      additionalProperties: false,
      properties: {
        artifact_id: {
          type: "string",
          description: "The artifact_id to verify."
        }
      },
      required: ["artifact_id"]
    }
  }
]);

function escapeLike(str) {
  return String(str).replace(/[\\%_]/g, (ch) => `\\${ch}`);
}

function queryAll(db, sql, params = []) {
  const stmt = db.prepare(sql);
  const rows = [];
  try {
    stmt.bind(params);
    while (stmt.step()) {
      rows.push(stmt.getAsObject());
    }
    return rows;
  } finally {
    stmt.free();
  }
}

function queryOne(db, sql, params = []) {
  const stmt = db.prepare(sql);
  try {
    stmt.bind(params);
    if (stmt.step()) {
      return stmt.getAsObject();
    }
    return null;
  } finally {
    stmt.free();
  }
}

function formatArtifactRow(row) {
  return {
    node_type: "artifact",
    artifact_id: row.artifact_id,
    canonical_url: row.canonical_url ?? null,
    local_path: row.local_path ?? null,
    retrieved_at: row.retrieved_at,
    content_type: row.content_type ?? null,
    byte_length: row.byte_length ?? null,
    sha256: row.sha256 ?? null,
    ingest_status: row.ingest_status,
    error_reason: row.error_reason ?? null
  };
}

function formatClaimRow(row) {
  const isGap = row.status === "named_gap";
  return {
    node_type: "claim",
    claim_id: row.claim_id,
    statement: row.statement,
    status: row.status,
    gap_name: row.gap_name ?? null,
    is_gap: isGap,
    created_at: row.created_at
  };
}

function formatSourceRow(row) {
  return {
    node_type: "source",
    source_id: row.source_id,
    name: row.name,
    canonical_uri: row.canonical_uri ?? null,
    source_type: row.source_type ?? null,
    created_at: row.created_at
  };
}

function formatClusterRow(row) {
  return {
    node_type: "cluster",
    cluster_id: row.cluster_id,
    name: row.name,
    description: row.description ?? null,
    created_at: row.created_at
  };
}

const ARTIFACT_META_COLUMNS =
  "a.artifact_id, a.canonical_url, a.local_path, a.retrieved_at, a.content_type, a.byte_length, a.sha256, a.ingest_status, a.error_reason";

export class VeritasQueryEngine {
  constructor(dbOrStore) {
    this.db = dbOrStore?.db || dbOrStore;
    if (!this.db || typeof this.db.prepare !== "function") {
      throw new TypeError("VeritasQueryEngine requires a SQLite-WASM Database or VeritasStore instance");
    }
  }

  /**
   * Dispatch a read-only engine method by canonical method name.
   * Shared by MCP, Plain Local API, and the Native Messaging Extension Gateway.
   */
  async execute(method, params = {}) {
    switch (method) {
      case "query":
        return this.querySync(params);
      case "list_gaps":
        return this.listNamedGapsSync(params);
      case "verify_artifact":
        return await this.verifyArtifact(params?.artifact_id);
      default:
        return {
          ok: false,
          results: [],
          total_matches: 0,
          reason_code: "UNKNOWN_METHOD",
          error: `Unsupported read-only query engine method: ${String(method)}`
        };
    }
  }

  async query(params = {}, context = {}) {
    const res = this.querySync(params, context);
    if (!res.ok || !Array.isArray(res.results)) return res;

    const tenantAuthorized = context && context.tenantAuthorized === true;
    for (const item of res.results) {
      const chain = item?.evidence_chain;
      if (!chain || params.node_type !== "claim") continue;
      const evidenceItems = [];
      for (const a of chain.nodes?.artifacts || []) {
        const rawRow = queryOne(
          this.db,
          "SELECT raw_bytes, sha256, ingest_status FROM artifacts WHERE artifact_id = ?",
          [a.artifact_id]
        );
        const hasRawBytes =
          rawRow && rawRow.raw_bytes !== null && rawRow.raw_bytes !== undefined;
        let sha256Verified = false;
        if (
          hasRawBytes &&
          rawRow.ingest_status === "ok" &&
          typeof rawRow.sha256 === "string" &&
          /^[a-f0-9]{64}$/i.test(rawRow.sha256)
        ) {
          const bytes =
            rawRow.raw_bytes instanceof Uint8Array
              ? rawRow.raw_bytes
              : new Uint8Array(rawRow.raw_bytes);
          sha256Verified = (await computeSha256Hex(bytes)) === rawRow.sha256.toLowerCase();
        }

        const artifactEdges = (chain.edges || []).filter(
          (e) =>
            (e.from_type === "artifact" && e.from_id === a.artifact_id) ||
            (e.to_type === "artifact" && e.to_id === a.artifact_id)
        );
        let stance = "neutral";
        if (artifactEdges.some((e) => e.type === "contradicts")) {
          stance = "contradicts";
        } else if (
          artifactEdges.some((e) => e.type === "supported_by" || e.type === "supports")
        ) {
          stance = "supports";
        }

        evidenceItems.push({
          artifactId: a.artifact_id,
          sourceId: a.source_id || a.canonical_url || a.artifact_id,
          artifactAvailable: Boolean(hasRawBytes && rawRow.ingest_status === "ok"),
          sha256Verified,
          validProvenanceMetadata:
            Boolean(a.canonical_url || a.local_path) && Boolean(a.retrieved_at),
          freshnessOk: true,
          stance,
        });
      }
      chain.evidence_evaluation = evaluateClaimEvidence({
        claimId: chain.evidence_evaluation?.claimId || item.claim_id || item.node?.claim_id,
        tenantAuthorized,
        evidenceItems,
      });
    }
    return res;
  }

  async listNamedGaps(params = {}) {
    return this.listNamedGapsSync(params);
  }

  listNamedGapsSync(params = {}) {
    const filters = { status: "named_gap" };
    if (params?.cluster_id !== undefined && params.cluster_id !== null && params.cluster_id !== "") {
      filters.cluster_id = params.cluster_id;
    }
    return this.querySync({
      node_type: "claim",
      filters,
      depth: 1,
      limit: params?.limit ?? DEFAULT_LIMIT,
      offset: params?.offset ?? 0
    });
  }

  querySync(params = {}, context = {}) {
    if (!params || typeof params !== "object" || Array.isArray(params)) {
      return this._errorResponse(params, "INVALID_QUERY", "Query must be a JSON object");
    }

    const nodeType = params.node_type;
    if (!VALID_NODE_TYPES.includes(nodeType)) {
      return this._errorResponse(
        params,
        "INVALID_NODE_TYPE",
        `node_type must be one of: ${VALID_NODE_TYPES.join(", ")}`
      );
    }

    const filters = params.filters === undefined ? {} : params.filters;
    if (filters === null || typeof filters !== "object" || Array.isArray(filters)) {
      return this._errorResponse(params, "INVALID_FILTER", "filters must be a plain object");
    }

    const allowedKeys = ALLOWED_FILTERS[nodeType];
    for (const key of Object.keys(filters)) {
      if (!allowedKeys.includes(key)) {
        return this._errorResponse(
          params,
          "INVALID_FILTER",
          `Unsupported filter "${key}" for node_type "${nodeType}". Allowed: ${allowedKeys.join(", ")}`
        );
      }
    }

    if (
      nodeType === "claim" &&
      filters.is_gap !== undefined &&
      typeof filters.is_gap !== "boolean"
    ) {
      return this._errorResponse(
        params,
        "INVALID_FILTER",
        'Filter "is_gap" must be a boolean'
      );
    }

    const depth = params.depth === undefined ? DEFAULT_DEPTH : params.depth;
    if (!Number.isInteger(depth) || depth < 0 || depth > MAX_DEPTH) {
      return this._errorResponse(
        params,
        "INVALID_DEPTH",
        `depth must be an integer between 0 and ${MAX_DEPTH}`
      );
    }

    const limit = params.limit === undefined ? DEFAULT_LIMIT : params.limit;
    if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) {
      return this._errorResponse(
        params,
        "INVALID_LIMIT",
        `limit must be an integer between 1 and ${MAX_LIMIT}`
      );
    }

    const offset = params.offset === undefined ? 0 : params.offset;
    if (!Number.isInteger(offset) || offset < 0) {
      return this._errorResponse(params, "INVALID_OFFSET", "offset must be a non-negative integer");
    }

    const normalizedQuery = { node_type: nodeType, filters, depth, limit, offset };
    const { fromSql, whereClauses, bindParams, selectCols, orderBy, tableName, formatter, idField } =
      this._buildFilterSql(nodeType, filters);

    const whereSql = whereClauses.length ? `WHERE ${whereClauses.join(" AND ")}` : "";
    const countRow = queryOne(
      this.db,
      `SELECT COUNT(*) AS cnt FROM ${fromSql} ${whereSql}`,
      bindParams
    );
    const totalMatches = Number(countRow?.cnt || 0);

    if (totalMatches === 0) {
      const storeCountRow = queryOne(this.db, `SELECT COUNT(*) AS cnt FROM ${tableName}`);
      const reasonCode = Number(storeCountRow?.cnt || 0) === 0 ? "EMPTY_STORE" : "NO_MATCHING_NODES";
      return {
        ok: true,
        query: normalizedQuery,
        total_matches: 0,
        count: 0,
        reason_code: reasonCode,
        results: [],
        named_gaps: []
      };
    }

    const rows = queryAll(
      this.db,
      `SELECT ${selectCols} FROM ${fromSql} ${whereSql} ORDER BY ${orderBy} LIMIT ? OFFSET ?`,
      [...bindParams, limit, offset]
    );

    if (rows.length === 0) {
      return {
        ok: true,
        query: normalizedQuery,
        total_matches: totalMatches,
        count: 0,
        reason_code: "OFFSET_OUT_OF_RANGE",
        results: [],
        named_gaps: []
      };
    }

    const topLevelGaps = new Map();
    const tenantAuthorized = context && context.tenantAuthorized === true;
    const results = rows.map((row) => {
      const node = formatter(row);
      const evidenceChain = this._buildEvidenceChain(nodeType, node[idField], node, depth, { tenantAuthorized });
      for (const gap of evidenceChain.named_gaps) {
        topLevelGaps.set(gap.claim_id, gap);
      }
      return {
        node,
        evidence_chain: evidenceChain
      };
    });

    const namedGaps = [...topLevelGaps.values()].sort((a, b) =>
      a.claim_id.localeCompare(b.claim_id)
    );

    return {
      ok: true,
      query: normalizedQuery,
      total_matches: totalMatches,
      count: results.length,
      reason_code: "OK",
      results,
      named_gaps: namedGaps
    };
  }

  async verifyArtifact(artifactId) {
    if (!artifactId || typeof artifactId !== "string") {
      return {
        ok: false,
        artifact_id: artifactId ?? null,
        verified: false,
        reason_code: "INVALID_ARTIFACT_ID",
        error: "artifact_id must be a non-empty string"
      };
    }

    const row = queryOne(
      this.db,
      `SELECT artifact_id, canonical_url, local_path, retrieved_at, content_type,
              byte_length, sha256, raw_bytes, ingest_status, error_reason
       FROM artifacts
       WHERE artifact_id = ?`,
      [artifactId]
    );

    if (!row) {
      return {
        ok: true,
        artifact_id: artifactId,
        ingest_status: null,
        stored_sha256: null,
        computed_sha256: null,
        byte_length: null,
        verified: false,
        reason_code: "ARTIFACT_NOT_FOUND"
      };
    }

    if (row.ingest_status === "failed" || row.raw_bytes === null || row.raw_bytes === undefined) {
      return {
        ok: true,
        artifact_id: row.artifact_id,
        ingest_status: row.ingest_status,
        stored_sha256: row.sha256 ?? null,
        computed_sha256: null,
        byte_length: row.byte_length ?? null,
        verified: false,
        reason_code: "INGEST_FAILED_NO_BYTES"
      };
    }

    const rawBytes =
      row.raw_bytes instanceof Uint8Array ? row.raw_bytes : new Uint8Array(row.raw_bytes);
    const computedSha256 = await computeSha256Hex(rawBytes);
    const matches =
      typeof row.sha256 === "string" &&
      computedSha256 === row.sha256 &&
      rawBytes.byteLength === row.byte_length;

    return {
      ok: true,
      artifact_id: row.artifact_id,
      ingest_status: row.ingest_status,
      stored_sha256: row.sha256,
      computed_sha256: computedSha256,
      byte_length: rawBytes.byteLength,
      verified: matches,
      reason_code: matches ? "VERIFIED" : "HASH_MISMATCH"
    };
  }

  _errorResponse(query, reasonCode, error) {
    return {
      ok: false,
      query: query ?? null,
      total_matches: 0,
      count: 0,
      reason_code: reasonCode,
      results: [],
      named_gaps: [],
      error
    };
  }

  _buildFilterSql(nodeType, filters) {
    const whereClauses = [];
    const bindParams = [];

    if (nodeType === "artifact") {
      if (filters.artifact_id !== undefined) {
        whereClauses.push("a.artifact_id = ?");
        bindParams.push(String(filters.artifact_id));
      }
      if (filters.canonical_url !== undefined) {
        whereClauses.push("a.canonical_url = ?");
        bindParams.push(String(filters.canonical_url));
      }
      if (filters.local_path !== undefined) {
        whereClauses.push("a.local_path = ?");
        bindParams.push(String(filters.local_path));
      }
      if (filters.content_type !== undefined) {
        whereClauses.push("a.content_type = ?");
        bindParams.push(String(filters.content_type));
      }
      if (filters.sha256 !== undefined) {
        if (filters.sha256 === null) {
          whereClauses.push("a.sha256 IS NULL");
        } else {
          whereClauses.push("a.sha256 = ?");
          bindParams.push(String(filters.sha256).toLowerCase());
        }
      }
      if (filters.ingest_status !== undefined) {
        whereClauses.push("a.ingest_status = ?");
        bindParams.push(String(filters.ingest_status));
      }
      if (filters.retrieved_after !== undefined) {
        whereClauses.push("a.retrieved_at >= ?");
        bindParams.push(String(filters.retrieved_after));
      }
      if (filters.retrieved_before !== undefined) {
        whereClauses.push("a.retrieved_at <= ?");
        bindParams.push(String(filters.retrieved_before));
      }
      if (filters.text !== undefined) {
        const pattern = `%${escapeLike(filters.text)}%`;
        whereClauses.push(
          "(COALESCE(a.canonical_url, '') LIKE ? ESCAPE '\\' OR COALESCE(a.local_path, '') LIKE ? ESCAPE '\\' OR COALESCE(a.content_type, '') LIKE ? ESCAPE '\\' OR a.artifact_id LIKE ? ESCAPE '\\')"
        );
        bindParams.push(pattern, pattern, pattern, pattern);
      }
      if (filters.source_id !== undefined) {
        whereClauses.push(
          "EXISTS (SELECT 1 FROM artifact_published_by_source apbs WHERE apbs.artifact_id = a.artifact_id AND apbs.source_id = ?)"
        );
        bindParams.push(String(filters.source_id));
      }
      if (filters.claim_id !== undefined) {
        whereClauses.push(
          "EXISTS (SELECT 1 FROM artifact_supports_claim asc_e WHERE asc_e.artifact_id = a.artifact_id AND asc_e.claim_id = ?)"
        );
        bindParams.push(String(filters.claim_id));
      }

      return {
        tableName: "artifacts",
        fromSql: "artifacts a",
        selectCols: ARTIFACT_META_COLUMNS,
        whereClauses,
        bindParams,
        orderBy: "a.artifact_id ASC",
        formatter: formatArtifactRow,
        idField: "artifact_id"
      };
    }

    if (nodeType === "claim") {
      if (filters.claim_id !== undefined) {
        whereClauses.push("c.claim_id = ?");
        bindParams.push(String(filters.claim_id));
      }
      if (filters.statement !== undefined) {
        whereClauses.push("c.statement = ?");
        bindParams.push(String(filters.statement));
      }
      if (filters.status !== undefined) {
        whereClauses.push("c.status = ?");
        bindParams.push(String(filters.status));
      }
      if (filters.gap_name !== undefined) {
        whereClauses.push("c.gap_name = ?");
        bindParams.push(String(filters.gap_name));
      }
      if (filters.is_gap !== undefined) {
        whereClauses.push(filters.is_gap ? "c.status = 'named_gap'" : "c.status = 'supported'");
      }
      if (filters.text !== undefined) {
        const pattern = `%${escapeLike(filters.text)}%`;
        whereClauses.push(
          "(c.statement LIKE ? ESCAPE '\\' OR COALESCE(c.gap_name, '') LIKE ? ESCAPE '\\' OR c.claim_id LIKE ? ESCAPE '\\')"
        );
        bindParams.push(pattern, pattern, pattern);
      }
      if (filters.cluster_id !== undefined) {
        whereClauses.push(
          "EXISTS (SELECT 1 FROM claim_belongs_to_cluster cbtc WHERE cbtc.claim_id = c.claim_id AND cbtc.cluster_id = ?)"
        );
        bindParams.push(String(filters.cluster_id));
      }
      if (filters.artifact_id !== undefined) {
        whereClauses.push(
          "EXISTS (SELECT 1 FROM artifact_supports_claim asc_e WHERE asc_e.claim_id = c.claim_id AND asc_e.artifact_id = ?)"
        );
        bindParams.push(String(filters.artifact_id));
      }

      return {
        tableName: "claims",
        fromSql: "claims c",
        selectCols: "c.claim_id, c.statement, c.status, c.gap_name, c.created_at",
        whereClauses,
        bindParams,
        orderBy: "c.claim_id ASC",
        formatter: formatClaimRow,
        idField: "claim_id"
      };
    }

    if (nodeType === "source") {
      if (filters.source_id !== undefined) {
        whereClauses.push("s.source_id = ?");
        bindParams.push(String(filters.source_id));
      }
      if (filters.name !== undefined) {
        whereClauses.push("s.name = ?");
        bindParams.push(String(filters.name));
      }
      if (filters.canonical_uri !== undefined) {
        whereClauses.push("s.canonical_uri = ?");
        bindParams.push(String(filters.canonical_uri));
      }
      if (filters.source_type !== undefined) {
        whereClauses.push("s.source_type = ?");
        bindParams.push(String(filters.source_type));
      }
      if (filters.text !== undefined) {
        const pattern = `%${escapeLike(filters.text)}%`;
        whereClauses.push(
          "(s.name LIKE ? ESCAPE '\\' OR COALESCE(s.canonical_uri, '') LIKE ? ESCAPE '\\' OR s.source_id LIKE ? ESCAPE '\\')"
        );
        bindParams.push(pattern, pattern, pattern);
      }
      if (filters.artifact_id !== undefined) {
        whereClauses.push(
          "EXISTS (SELECT 1 FROM artifact_published_by_source apbs WHERE apbs.source_id = s.source_id AND apbs.artifact_id = ?)"
        );
        bindParams.push(String(filters.artifact_id));
      }

      return {
        tableName: "sources",
        fromSql: "sources s",
        selectCols: "s.source_id, s.name, s.canonical_uri, s.source_type, s.created_at",
        whereClauses,
        bindParams,
        orderBy: "s.source_id ASC",
        formatter: formatSourceRow,
        idField: "source_id"
      };
    }

    // cluster
    if (filters.cluster_id !== undefined) {
      whereClauses.push("cl.cluster_id = ?");
      bindParams.push(String(filters.cluster_id));
    }
    if (filters.name !== undefined) {
      whereClauses.push("cl.name = ?");
      bindParams.push(String(filters.name));
    }
    if (filters.description !== undefined) {
      whereClauses.push("cl.description = ?");
      bindParams.push(String(filters.description));
    }
    if (filters.text !== undefined) {
      const pattern = `%${escapeLike(filters.text)}%`;
      whereClauses.push(
        "(cl.name LIKE ? ESCAPE '\\' OR COALESCE(cl.description, '') LIKE ? ESCAPE '\\' OR cl.cluster_id LIKE ? ESCAPE '\\')"
      );
      bindParams.push(pattern, pattern, pattern);
    }
    if (filters.claim_id !== undefined) {
      whereClauses.push(
        "EXISTS (SELECT 1 FROM claim_belongs_to_cluster cbtc WHERE cbtc.cluster_id = cl.cluster_id AND cbtc.claim_id = ?)"
      );
      bindParams.push(String(filters.claim_id));
    }

    return {
      tableName: "clusters",
      fromSql: "clusters cl",
      selectCols: "cl.cluster_id, cl.name, cl.description, cl.created_at",
      whereClauses,
      bindParams,
      orderBy: "cl.cluster_id ASC",
      formatter: formatClusterRow,
      idField: "cluster_id"
    };
  }

  _buildEvidenceChain(rootType, rootId, rootNode, depth, { tenantAuthorized = false } = {}) {
    const visited = new Set([`${rootType}:${rootId}`]);
    const artifacts = new Map();
    const claims = new Map();
    const sources = new Map();
    const clusters = new Map();
    const edges = new Map();

    const registerNode = (type, node) => {
      if (type === "artifact") artifacts.set(node.artifact_id, node);
      else if (type === "claim") claims.set(node.claim_id, node);
      else if (type === "source") sources.set(node.source_id, node);
      else if (type === "cluster") clusters.set(node.cluster_id, node);
    };

    registerNode(rootType, rootNode);

    let frontier = [{ type: rootType, id: rootId }];

    for (let step = 0; step < depth && frontier.length > 0; step++) {
      const nextFrontier = [];

      const enqueue = (type, id, node) => {
        registerNode(type, node);
        const key = `${type}:${id}`;
        if (!visited.has(key)) {
          visited.add(key);
          nextFrontier.push({ type, id });
        }
      };

      const recordEdge = (edge) => {
        const key = `${edge.type}|${edge.from_type}:${edge.from_id}|${edge.to_type}:${edge.to_id}`;
        if (!edges.has(key)) {
          edges.set(key, edge);
        }
      };

      for (const current of frontier) {
        if (current.type === "artifact") {
          const claimRows = queryAll(
            this.db,
            `SELECT c.claim_id, c.statement, c.status, c.gap_name, c.created_at, asc_e.excerpt
             FROM artifact_supports_claim asc_e
             JOIN claims c ON c.claim_id = asc_e.claim_id
             WHERE asc_e.artifact_id = ?
             ORDER BY c.claim_id ASC`,
            [current.id]
          );
          for (const row of claimRows) {
            const node = formatClaimRow(row);
            recordEdge({
              type: "supports",
              from_type: "artifact",
              from_id: current.id,
              to_type: "claim",
              to_id: node.claim_id,
              excerpt: row.excerpt ?? null
            });
            enqueue("claim", node.claim_id, node);
          }

          const sourceRows = queryAll(
            this.db,
            `SELECT s.source_id, s.name, s.canonical_uri, s.source_type, s.created_at
             FROM artifact_published_by_source apbs
             JOIN sources s ON s.source_id = apbs.source_id
             WHERE apbs.artifact_id = ?
             ORDER BY s.source_id ASC`,
            [current.id]
          );
          for (const row of sourceRows) {
            const node = formatSourceRow(row);
            recordEdge({
              type: "published_by",
              from_type: "artifact",
              from_id: current.id,
              to_type: "source",
              to_id: node.source_id
            });
            enqueue("source", node.source_id, node);
          }
        } else if (current.type === "claim") {
          const artifactRows = queryAll(
            this.db,
            `SELECT ${ARTIFACT_META_COLUMNS}, asc_e.excerpt
             FROM artifact_supports_claim asc_e
             JOIN artifacts a ON a.artifact_id = asc_e.artifact_id
             WHERE asc_e.claim_id = ?
             ORDER BY a.artifact_id ASC`,
            [current.id]
          );
          for (const row of artifactRows) {
            const node = formatArtifactRow(row);
            recordEdge({
              type: "supports",
              from_type: "artifact",
              from_id: node.artifact_id,
              to_type: "claim",
              to_id: current.id,
              excerpt: row.excerpt ?? null
            });
            enqueue("artifact", node.artifact_id, node);
          }

          const clusterRows = queryAll(
            this.db,
            `SELECT cl.cluster_id, cl.name, cl.description, cl.created_at
             FROM claim_belongs_to_cluster cbtc
             JOIN clusters cl ON cl.cluster_id = cbtc.cluster_id
             WHERE cbtc.claim_id = ?
             ORDER BY cl.cluster_id ASC`,
            [current.id]
          );
          for (const row of clusterRows) {
            const node = formatClusterRow(row);
            recordEdge({
              type: "belongs_to",
              from_type: "claim",
              from_id: current.id,
              to_type: "cluster",
              to_id: node.cluster_id
            });
            enqueue("cluster", node.cluster_id, node);
          }
        } else if (current.type === "source") {
          const artifactRows = queryAll(
            this.db,
            `SELECT ${ARTIFACT_META_COLUMNS}
             FROM artifact_published_by_source apbs
             JOIN artifacts a ON a.artifact_id = apbs.artifact_id
             WHERE apbs.source_id = ?
             ORDER BY a.artifact_id ASC`,
            [current.id]
          );
          for (const row of artifactRows) {
            const node = formatArtifactRow(row);
            recordEdge({
              type: "published_by",
              from_type: "artifact",
              from_id: node.artifact_id,
              to_type: "source",
              to_id: current.id
            });
            enqueue("artifact", node.artifact_id, node);
          }
        } else if (current.type === "cluster") {
          const claimRows = queryAll(
            this.db,
            `SELECT c.claim_id, c.statement, c.status, c.gap_name, c.created_at
             FROM claim_belongs_to_cluster cbtc
             JOIN claims c ON c.claim_id = cbtc.claim_id
             WHERE cbtc.cluster_id = ?
             ORDER BY c.claim_id ASC`,
            [current.id]
          );
          for (const row of claimRows) {
            const node = formatClaimRow(row);
            recordEdge({
              type: "belongs_to",
              from_type: "claim",
              from_id: node.claim_id,
              to_type: "cluster",
              to_id: current.id
            });
            enqueue("claim", node.claim_id, node);
          }
        }
      }

      frontier = nextFrontier;
    }

    const sortedArtifacts = [...artifacts.values()].sort((a, b) =>
      a.artifact_id.localeCompare(b.artifact_id)
    );
    const sortedClaims = [...claims.values()].sort((a, b) =>
      a.claim_id.localeCompare(b.claim_id)
    );
    const sortedSources = [...sources.values()].sort((a, b) =>
      a.source_id.localeCompare(b.source_id)
    );
    const sortedClusters = [...clusters.values()].sort((a, b) =>
      a.cluster_id.localeCompare(b.cluster_id)
    );
    const sortedEdges = [...edges.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([, edge]) => edge);

    const verifiedArtifactsCount = sortedArtifacts.filter(
      (a) => a.ingest_status === "ok" && typeof a.sha256 === "string" && a.sha256.length === 64
    ).length;

    const namedGaps = sortedClaims
      .filter((c) => c.status === "named_gap")
      .map((c) => ({
        claim_id: c.claim_id,
        gap_name: c.gap_name,
        statement: c.statement,
        reason_code: "NO_SUPPORTING_ARTIFACT_WITH_SHA256"
      }));

    const evidenceEvaluation =
      rootType === "claim"
        ? evaluateClaimEvidence({
            claimId: rootId,
            tenantAuthorized,
            evidenceItems: sortedArtifacts.map((a) => {
              const rawRow = queryOne(
                this.db,
                "SELECT raw_bytes, sha256, ingest_status FROM artifacts WHERE artifact_id = ?",
                [a.artifact_id]
              );
              const hasRawBytes =
                rawRow &&
                rawRow.raw_bytes !== null &&
                rawRow.raw_bytes !== undefined;
              const artifactEdges = sortedEdges.filter(
                (e) =>
                  (e.from_type === "artifact" && e.from_id === a.artifact_id) ||
                  (e.to_type === "artifact" && e.to_id === a.artifact_id)
              );
              let stance = "neutral";
              if (artifactEdges.some((e) => e.type === "contradicts")) {
                stance = "contradicts";
              } else if (
                artifactEdges.some((e) => e.type === "supported_by" || e.type === "supports")
              ) {
                stance = "supports";
              }

              return {
                artifactId: a.artifact_id,
                sourceId: a.source_id || a.canonical_url || a.artifact_id,
                artifactAvailable: Boolean(hasRawBytes && rawRow.ingest_status === "ok"),
                // Sync path cannot await WebCrypto subtle.digest; fail closed until async query() verifies bytes
                sha256Verified: false,
                validProvenanceMetadata:
                  Boolean(a.canonical_url || a.local_path) && Boolean(a.retrieved_at),
                freshnessOk: true,
                stance,
              };
            }),
          })
        : null;

    return {
      depth,
      nodes: {
        artifacts: sortedArtifacts,
        claims: sortedClaims,
        sources: sortedSources,
        clusters: sortedClusters
      },
      edges: sortedEdges,
      verified_artifact_count: verifiedArtifactsCount,
      named_gaps: namedGaps,
      ...(evidenceEvaluation ? { evidence_evaluation: evidenceEvaluation } : {}),
    };
  }
}
