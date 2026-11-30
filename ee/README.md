# Veritas Enterprise Edition (EE)

Veritas Enterprise Edition extends the core deterministic SQLite-WASM query engine with multi-seat provenance synchronization, Merkle tree cryptographic proof generation, and automated compliance notarization.

---

## 🏛️ Architecture & Extensions

```text
       ┌─────────────────────────────────────────────────────────────┐
       │             Veritas Core (Community / BSL 1.1)              │
       │   - Deterministic SQLite-WASM Graph Engine                  │
       │   - Primary Raw-Byte SHA-256 Hashing                        │
       │   - Read-Only MCP Stdio Server (Front Door A)               │
       │   - 127.0.0.1 Plain Local API (Front Door B)                │
       │   - Chrome MV3 Native Messaging Gateway                     │
       └──────────────┬───────────────────────────────┬──────────────┘
                      │                               │
                      ▼                               ▼
       ┌──────────────────────────────┐┌─────────────────────────────┐
       │   ee/src/enterprise-sync.mjs ││  ee/src/proof-exporter.mjs  │
       │   - Multi-Seat Provenance    ││  - Merkle Tree Notarization │
       │   - Warehouse / Snowflake    ││  - SOC 2 / HIPAA Receipts   │
       │   - Central Graph Mesh       ││  - Tamper-Evident Receipts  │
       └──────────────────────────────┘└─────────────────────────────┘
```

### 1. Enterprise Provenance Sync (`ee/src/enterprise-sync.mjs`)
Replicates local verified claims, artifact hashes, and named gaps across distributed team members, CI/CD runners, and central cloud data warehouses (Snowflake, BigQuery, or Helmian Cloud).

### 2. Cryptographic Proof Exporter (`ee/src/proof-exporter.mjs`)
Aggregates sets of verified SHA-256 hashes into deterministic Merkle roots, generating audit receipts for compliance, legal hold, and third-party verification.

---

## ⚖️ Community Core vs. Enterprise Edition

| Capability | Veritas Community (BSL 1.1) | Veritas Enterprise (EE) |
|---|---|---|
| **License & Self-Hosting** | ✅ **Free for internal production self-hosting** | 💼 Commercial enterprise license |
| **Deterministic SQLite-WASM** | ✅ Included (`src/schema.mjs`) | ✅ Included |
| **MCP Server (Front Door A)** | ✅ Included (`src/mcp-server.mjs`) | ✅ Included |
| **Localhost API (Front Door B)** | ✅ Included (`src/local-api.mjs`) | ✅ Included |
| **Chrome MV3 Native Gateway** | ✅ Included (`src/gateway/`) | ✅ Included |
| **Centralized Fleet Sync** | ❌ Local desktop extension only | ✅ [`ee/src/enterprise-sync.mjs`](ee/src/enterprise-sync.mjs) |
| **Merkle Audit Receipts** | ❌ Manual hash check | ✅ [`ee/src/proof-exporter.mjs`](ee/src/proof-exporter.mjs) |
| **Commercial SaaS Hosting** | ❌ Restricted under BSL 1.1 | ✅ Authorized |
| **Dedicated Support & SLA** | GitHub Issues | 99.99% SLA & 24/7 Response |

---

## 💳 Enterprise Pricing

| Tier | Price | Model | Highlights |
|---|---|---|---|
| **Community Edition** | **$0 / Free** | Local / Self-Hosted | Full deterministic query engine, BSL 1.1 self-hosting grant, 14/14 test suite. |
| **Business Starter** | **$199 / mo** | Cloud / Team | Centralized audit log, 5 seats, email support. |
| **Business Pro** | **$499 / mo** | Cloud / Team | Up to 25 seats, automated team sync, Slack support. |
| **Enterprise Edition** | **From $1,999 / mo** | Hybrid / On-Prem | Unlimited seats, custom data warehouse connectors, dedicated SLA. |

To purchase an Enterprise license key or schedule a security review:
- Visit: [https://helmian.cloud/pricing](https://helmian.cloud/pricing)
- Contact: [support@helmian.cloud](mailto:support@helmian.cloud)
