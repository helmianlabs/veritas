# Veritas Query Layer

> Local SQLite-WASM knowledge base, deterministic knowledge graph, shared query engine, read-only MCP server, localhost-only plain API, and Chrome Native Messaging gateway.
> Licensed under the [Business Source License 1.1](LICENSE) · Free for internal production self-hosting · Converts to **MPL-2.0** on **November 30, 2030**.

Zero AI calls anywhere in the pipeline. Parsing, hashing, indexing, graph constraints, and queries are deterministic code.

---

## 🏛️ Open Core & Enterprise Edition (`ee/`)

Following the GitLab open-core model, Veritas core is fully functional, open, and free to self-host internally. Enterprise extensions are isolated in the [`ee/`](ee/) directory:

| Capability | Veritas Community (BSL 1.1) | Enterprise Edition (EE) |
|---|---|---|
| **License & Self-Hosting** | ✅ **Free for internal production self-hosting** | 💼 Commercial enterprise license |
| **Deterministic SQLite-WASM** | ✅ Included (`src/schema.mjs`) | ✅ Included |
| **MCP Server (Front Door A)** | ✅ Included (`src/mcp-server.mjs`) | ✅ Included |
| **Localhost API (Front Door B)** | ✅ Included (`src/local-api.mjs`) | ✅ Included |
| **Chrome MV3 Native Gateway** | ✅ Included (`src/gateway/`) | ✅ Included |
| **Centralized Fleet Sync** | ❌ Local desktop extension only | ✅ [`ee/src/enterprise-sync.mjs`](ee/src/enterprise-sync.mjs) |
| **Merkle Audit Receipts** | ❌ Manual hash check | ✅ [`ee/src/proof-exporter.mjs`](ee/src/proof-exporter.mjs) |
| **Commercial SaaS Hosting** | ❌ Restricted under BSL 1.1 | ✅ Authorized |
| **Dedicated Support & SLA** | Community GitHub Issues | 99.99% SLA & 24/7 Response |

---

## 💳 Enterprise Pricing

| Tier | Price | Model | Highlights |
|---|---|---|---|
| **Community Edition** | **$0 / Free** | Local / Self-Hosted | Full deterministic query engine, Boolean/Bayesian evaluator, BSL 1.1 self-hosting grant, 17/17 test suite. |
| **Business Starter** | **$199 / mo** | Cloud / Team | Centralized audit log, 5 seats, email support. |
| **Business Pro** | **$499 / mo** | Cloud / Team | Up to 25 seats, automated team sync, Slack support. |
| **Enterprise Edition** | **From $1,999 / mo** | Hybrid / On-Prem | Unlimited seats, custom data warehouse connectors, dedicated SLA. |

For enterprise licensing, contact [support@helmian.cloud](mailto:support@helmian.cloud) or visit [https://helmian.cloud/pricing](https://helmian.cloud/pricing).

---

## Architecture

```text
External AI Assistant ──(MCP stdio)──────────> Front Door A (src/mcp-server.mjs)
                                                        │
External Local Tool   ──(HTTP 127.0.0.1)─────> Front Door B (src/local-api.mjs)
                                                        │
                                       Native Messaging Companion (src/gateway/native-host.mjs)
                                                        │  (4-byte LE length-prefixed JSON stdio)
                                       Chrome MV3 Extension (extension/background/service-worker.js)
                                                        │
                                       Shared Query Engine (src/query-engine.mjs)
                                                        │
                                       SQLite-WASM + chrome.storage.local (src/storage.mjs)
```

---

## Components

1. **Storage (`src/schema.mjs`, `src/hash.mjs`, `src/storage.mjs`):**
   - SQLite compiled to WebAssembly (`sql.js`) running in the extension background service worker and persisting to `chrome.storage.local` (`ExtensionStoragePersistence`).
   - Every artifact stores `artifact_id`, `canonical_url` or `local_path`, `retrieved_at`, `content_type`, `byte_length`, `raw_bytes`, `sha256` (computed over the exact retrieved bytes), and `ingest_status`.
   - Failed fetches store `sha256 = NULL`, `raw_bytes = NULL`, `byte_length = NULL`, and `ingest_status = "failed"`. Never a synthetic digest.

2. **Knowledge Graph (`src/schema.mjs`, `src/storage.mjs`):**
   - Nodes: `artifact`, `claim`, `source`, `cluster`.
   - Edges: `artifact_supports_claim` (`supports`), `claim_belongs_to_cluster` (`belongs_to`), `artifact_published_by_source` (`published_by`).
   - SQLite triggers + constraints enforce that every supported claim links to at least one artifact with `ingest_status = "ok"` and a real 64-hex `sha256`. Any claim with no supporting artifact is stored explicitly with `status = "named_gap"` and a non-empty `gap_name`.

3. **Query Engine (`src/query-engine.mjs`):**
   - Single module, zero network calls, zero AI calls.
   - Accepts `{ node_type, filters, depth, limit, offset }` and returns matching nodes with their evidence chain and any `named_gaps`.
   - Empty results return `results: []` with an explicit `reason_code` (`EMPTY_STORE`, `NO_MATCHING_NODES`, `OFFSET_OUT_OF_RANGE`). Never falls back to unrelated data.

4. **Front Door A — MCP Server (`src/mcp-server.mjs`, `src/index.mjs`):**
   - Read-only MCP stdio server exposing `veritas_query`, `veritas_list_gaps`, and `veritas_verify_artifact` using schemas exported directly from `src/query-engine.mjs`.

5. **Front Door B — Plain Local API (`src/local-api.mjs`):**
   - Read-only HTTP API bound strictly to `127.0.0.1` (`POST /query`, `GET /query`, `GET /gaps`, `GET /artifacts/:artifact_id/verify`), returning the identical JSON response shape as MCP.

6. **Gateway (`src/gateway/native-messaging.mjs`, `src/gateway/native-host.mjs`, `native-host/`, `extension/`):**
   - Chrome Native Messaging companion process bridging the extension to Front Doors A and B.
   - See [docs/NATIVE_MESSAGING_SETUP.md](docs/NATIVE_MESSAGING_SETUP.md) for exact manifest and host registration steps.

---

## Development & Tests

```bash
npm install
npm run bundle:extension
npm test
```
