# Veritas Provenance Engine 🔍

> **Non-Biased Grounding & Deep Research Engine (Scribe 1154 Spec)**
> Licensed under the [Business Source License 1.1](LICENSE) · Converts to **MPL-2.0** on **July 29, 2030**.

Veritas implements the **Scribe 1154 Provenance Specification**. Rather than collapsing contested historical, empirical, or legal disputes into binary editorial labels, Veritas maps disputes into a **3-cluster partition** backed by primary archival records and cryptographic **SHA-256 chain of custody**.

---

## 🏛️ The Scribe 1154 Spec (3-Cluster Partition)

For any contested topic, Veritas partitions evidence into three required clusters:
1. **Cluster A (Institutional Consensus):** Statutory acts, official resolutions, regulatory agency reports.
2. **Cluster B (Primary Empirical Records):** Declassified signals intelligence, raw radar/telemetry logs, court filings with SHA-256 hashes.
3. **Cluster C (Dissenting Rigorous Analysis):** Eyewitness accounts, minority congressional dissents, published academic challenges.

---

## 💻 Dual-Tier Hybrid Retrieval (RRF $K=60$)

Veritas combines:
- **Tier 1 (Sparse):** PostgreSQL `ts_rank` lexical precision for exact statute numbers and code tokens.
- **Tier 2 (Dense):** 384-dimensional dense semantic vector recall (`all-MiniLM-L6-v2`).
- **Fusion:** Mathematical Reciprocal Rank Fusion ($K=60$) normalization.

---

## 🔌 MCP Server Setup

Connect Veritas directly to Claude Desktop, Cursor, Codex, or Gemini:

```json
{
  "mcpServers": {
    "veritas": {
      "command": "node",
      "args": ["src/index.mjs"]
    }
  }
}
```

---

## ⚖️ Community Edition vs. Enterprise Edition (EE)

| Feature | Community Edition (BSL 1.1) | Enterprise Edition (EE) / Teams |
|---|---|---|
| **Personal Use & Local Evaluation** | ✅ Free forever | ✅ Included |
| **Non-Commercial Research** | ✅ Full source available | ✅ Included |
| **Local MCP Server** | ✅ Included | ✅ High-concurrency cluster |
| **Scribe 1154 3-Cluster Partitioning** | ✅ Included | ✅ Real-time live archive sync |
| **Commercial SaaS Deployment** | ❌ Requires Paid License | ✅ Included |
| **Enterprise SHA-256 Hash Attestation** | ❌ Local verification only | ✅ Hardware Security Module (HSM) |
| **License Auto-Conversion Date** | 📅 July 29, 2030 (MPL-2.0) | 🛡️ Commercial SLA & Indemnity |

For commercial licensing inquiries, contact [licensing@dairyforge.com](mailto:licensing@dairyforge.com).
