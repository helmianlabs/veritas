import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateBooleanGates, evaluateClaimEvidence } from '../src/evidence-evaluator.mjs';

test('Veritas #1783: Boolean gates block unverified/tampered artifacts regardless of likelihoods', () => {
  const gate = evaluateBooleanGates({
    tenantAuthorized: true,
    artifactAvailable: true,
    sha256Verified: false,
    validProvenanceMetadata: true,
  });
  assert.equal(gate.passed, false);
  assert.deepEqual(gate.failedGates, ['sha256Verified']);

  const res = evaluateClaimEvidence({
    claimId: 'claim-tamper',
    evidenceItems: [
      {
        artifactId: 'art-bad',
        stance: 'supports',
        artifactAvailable: true,
        sha256Verified: false,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.99,
        likelihoodNull: 0.01,
      },
    ],
  });
  assert.equal(res.classification, 'INSUFFICIENT');
  assert.equal(res.abstainedNumeric, true);
  assert.ok(res.namedGaps[0].includes('sha256Verified'));
});

test('Veritas #1783: Syndicated duplicate reports in same independenceGroup do not inflate Bayesian confidence', () => {
  const single = evaluateClaimEvidence({
    claimId: 'claim-dup',
    priorProbability: 0.5,
    evidenceItems: [
      {
        artifactId: 'art-1',
        independenceGroup: 'wire-reuters-1',
        stance: 'supports',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.8,
        likelihoodNull: 0.2,
      },
    ],
  });

  const duplicated = evaluateClaimEvidence({
    claimId: 'claim-dup',
    priorProbability: 0.5,
    evidenceItems: [
      {
        artifactId: 'art-1',
        independenceGroup: 'wire-reuters-1',
        stance: 'supports',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.8,
        likelihoodNull: 0.2,
      },
      {
        artifactId: 'art-2-syndicated',
        independenceGroup: 'wire-reuters-1',
        stance: 'supports',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.8,
        likelihoodNull: 0.2,
      },
    ],
  });

  assert.equal(single.abstainedNumeric, false);
  assert.equal(duplicated.independentSupportGroups, 1);
  assert.equal(duplicated.posteriorProbability, single.posteriorProbability);
});

test('Veritas #1783: Contradictory evidence marks CONTESTED and lowers posterior', () => {
  const res = evaluateClaimEvidence({
    claimId: 'claim-contested',
    priorProbability: 0.5,
    evidenceItems: [
      {
        artifactId: 'art-pro',
        independenceGroup: 'src-a',
        stance: 'supports',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.8,
        likelihoodNull: 0.4,
      },
      {
        artifactId: 'art-con',
        independenceGroup: 'src-b',
        stance: 'contradicts',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.9,
        likelihoodNull: 0.1,
      },
    ],
  });

  assert.equal(res.classification, 'CONTESTED');
  assert.equal(res.independentSupportGroups, 1);
  assert.equal(res.independentContradictGroups, 1);
  assert.ok(res.posteriorProbability < 0.5);
});
