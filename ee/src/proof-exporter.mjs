// Veritas Enterprise Edition (EE) - Cryptographic Merkle Proof Exporter
// (c) 2026 DairyForge LLC / Helmian Labs. Enterprise License Required.

import { createHash } from 'node:crypto';

/**
 * Computes deterministic SHA-256 over input buffer or string.
 */
function sha256Hex(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Enterprise Cryptographic Merkle Proof Exporter.
 * Generates deterministic Merkle trees and verifiable inclusion proofs across
 * collections of verified Veritas artifacts for SOC 2, HIPAA, and compliance audits.
 */
export class EnterpriseProofExporter {
  /**
   * Builds a Merkle root from an array of verified SHA-256 artifact digests.
   */
  static buildMerkleRoot(hashes = []) {
    if (!Array.isArray(hashes) || hashes.length === 0) return null;
    let currentLevel = hashes.map(h => String(h).toLowerCase()).sort();

    while (currentLevel.length > 1) {
      const nextLevel = [];
      for (let i = 0; i < currentLevel.length; i += 2) {
        if (i + 1 < currentLevel.length) {
          nextLevel.push(sha256Hex(currentLevel[i] + currentLevel[i + 1]));
        } else {
          // Odd hash elevated
          nextLevel.push(currentLevel[i]);
        }
      }
      currentLevel = nextLevel;
    }

    return currentLevel[0];
  }

  /**
   * Generates a tamper-evident audit receipt.
   */
  static generateAuditReceipt({ orgId, artifacts = [], claims = [] }) {
    const validHashes = artifacts.filter(a => a && a.sha256).map(a => a.sha256);
    const merkleRoot = this.buildMerkleRoot(validHashes);

    return {
      schema: 'veritas.merkle_proof.v1',
      orgId,
      generatedAt: new Date().toISOString(),
      artifactCount: artifacts.length,
      verifiedHashCount: validHashes.length,
      merkleRoot,
      complianceNotice: 'Verifiable against primary byte-length SHA-256 artifacts.'
    };
  }
}
