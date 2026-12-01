import test from 'node:test';
import assert from 'node:assert/strict';
import { evaluateBooleanGates, evaluateClaimEvidence } from '../src/evidence-evaluator.mjs';

test('Veritas #1783: Boolean gates fail-closed by default and block unverified/tampered artifacts', () => {
  const defaultFail = evaluateBooleanGates();
  assert.equal(defaultFail.passed, false);
  assert.ok(defaultFail.failedGates.includes('tenantAuthorized'));

  const truthyRejected = evaluateBooleanGates({
    tenantAuthorized: 'true',
    artifactAvailable: 1,
    sha256Verified: true,
    validProvenanceMetadata: true,
    freshnessOk: true,
  });
  assert.equal(truthyRejected.passed, false);
  assert.deepEqual(truthyRejected.failedGates, ['tenantAuthorized', 'artifactAvailable']);

  const gate = evaluateBooleanGates({
    tenantAuthorized: true,
    artifactAvailable: true,
    sha256Verified: false,
    validProvenanceMetadata: true,
    freshnessOk: true,
  });
  assert.equal(gate.passed, false);
  assert.deepEqual(gate.failedGates, ['sha256Verified']);

  const res = evaluateClaimEvidence({
    claimId: 'claim-tamper',
    tenantAuthorized: true,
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

test('Veritas #1783: Syndicated duplicate reports pick strongest in independenceGroup and do not inflate confidence', () => {
  const single = evaluateClaimEvidence({
    claimId: 'claim-dup',
    tenantAuthorized: true,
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
    tenantAuthorized: true,
    priorProbability: 0.5,
    evidenceItems: [
      {
        artifactId: 'art-weak-first',
        independenceGroup: 'wire-reuters-1',
        stance: 'supports',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.55,
        likelihoodNull: 0.45,
      },
      {
        artifactId: 'art-2-stronger',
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
    tenantAuthorized: true,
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

test('Veritas #1783: Neutral/unknown stances never alter odds and invalid likelihoods (>1 / NaN) abstain', () => {
  const withNeutral = evaluateClaimEvidence({
    claimId: 'claim-neutral',
    tenantAuthorized: true,
    priorProbability: 0.5,
    evidenceItems: [
      {
        artifactId: 'art-support',
        independenceGroup: 'src-1',
        stance: 'supports',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.8,
        likelihoodNull: 0.2,
      },
      {
        artifactId: 'art-neutral',
        independenceGroup: 'src-2',
        stance: 'neutral',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 0.9,
        likelihoodNull: 0.1,
      },
    ],
  });
  assert.equal(withNeutral.posteriorProbability, 0.8);
  assert.equal(withNeutral.independentNeutralGroups, 1);

  const invalidLikelihood = evaluateClaimEvidence({
    claimId: 'claim-bad-lr',
    tenantAuthorized: true,
    priorProbability: 0.5,
    evidenceItems: [
      {
        artifactId: 'art-bad-lr',
        independenceGroup: 'src-1',
        stance: 'supports',
        artifactAvailable: true,
        sha256Verified: true,
        validProvenanceMetadata: true,
        likelihoodSupport: 1.5,
        likelihoodNull: 0.2,
      },
    ],
  });
  assert.equal(invalidLikelihood.abstainedNumeric, true);
  assert.equal(invalidLikelihood.posteriorProbability, null);
});
