// ee/test/ee.test.mjs
// Verification for Veritas Enterprise Edition modules
import assert from 'node:assert/strict';
import test from 'node:test';
import { EnterpriseProvenanceSync } from '../src/enterprise-sync.mjs';
import { EnterpriseProofExporter } from '../src/proof-exporter.mjs';

test('Veritas EE: EnterpriseProvenanceSync handles missing license key gracefully', async () => {
  const sync = new EnterpriseProvenanceSync({ apiKey: null });
  const res = await sync.syncBatch([{ artifact_id: 'art-1', sha256: 'a'.repeat(64) }]);
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'NO_LICENSE_KEY');
});

test('Veritas EE: EnterpriseProofExporter computes deterministic Merkle root', () => {
  const h1 = '1111111111111111111111111111111111111111111111111111111111111111';
  const h2 = '2222222222222222222222222222222222222222222222222222222222222222';
  
  const root = EnterpriseProofExporter.buildMerkleRoot([h1, h2]);
  assert.equal(typeof root, 'string');
  assert.equal(root.length, 64);

  const receipt = EnterpriseProofExporter.generateAuditReceipt({
    orgId: 'corp-omega',
    artifacts: [{ artifact_id: '1', sha256: h1 }, { artifact_id: '2', sha256: h2 }]
  });

  assert.equal(receipt.schema, 'veritas.merkle_proof.v1');
  assert.equal(receipt.orgId, 'corp-omega');
  assert.equal(receipt.merkleRoot, root);
  assert.equal(receipt.verifiedHashCount, 2);
});
