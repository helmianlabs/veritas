/**
 * Hybrid Deterministic Boolean + Calibrated Log-Odds Evidence Evaluator (#1783).
 *
 * Zero generative AI calls. Mandatory Boolean gates ALWAYS run first:
 * probabilistic scores can NEVER override access denial, missing artifacts,
 * or SHA-256 integrity failures.
 */

export const EVALUATOR_VERSION = '1.0.0';

/**
 * Mandatory Boolean pre-gates. Any failure blocks verification regardless of confidence.
 */
export function evaluateBooleanGates({
  tenantAuthorized = true,
  artifactAvailable = false,
  sha256Verified = false,
  validProvenanceMetadata = false,
  freshnessOk = true,
} = {}) {
  const gates = {
    tenantAuthorized: Boolean(tenantAuthorized),
    artifactAvailable: Boolean(artifactAvailable),
    sha256Verified: Boolean(sha256Verified),
    validProvenanceMetadata: Boolean(validProvenanceMetadata),
    freshnessOk: Boolean(freshnessOk),
  };

  const failedGates = Object.entries(gates)
    .filter(([, ok]) => !ok)
    .map(([name]) => name);

  return {
    passed: failedGates.length === 0,
    gates,
    failedGates,
  };
}

/**
 * Evaluates a set of evidence items for a claim:
 * - Enforces mandatory Boolean gates per item (failed/unverified items cannot contribute positive support).
 * - Deduplicates syndicated copies sharing the same `independenceGroup` so repeated reports do not inflate confidence.
 * - Uses deterministic log-odds Bayesian updating ONLY when calibrated likelihoods (`likelihoodSupport`, `likelihoodNull`) are supplied;
 *   otherwise abstains from numeric posterior and returns qualitative status + named gaps.
 */
export function evaluateClaimEvidence({
  claimId,
  tenantAuthorized = true,
  priorProbability = 0.5,
  evidenceItems = [],
} = {}) {
  if (!tenantAuthorized) {
    return {
      claimId,
      evaluatorVersion: EVALUATOR_VERSION,
      classification: 'INACCESSIBLE',
      reasonCode: 'TENANT_UNAUTHORIZED',
      posteriorProbability: null,
      abstainedNumeric: true,
      namedGaps: ['Tenant authorization failed'],
      independentSupportGroups: 0,
      independentContradictGroups: 0,
    };
  }

  const namedGaps = [];
  const seenGroups = new Map(); // groupKey -> strongest verified item

  for (const item of evidenceItems) {
    const gate = evaluateBooleanGates({
      tenantAuthorized: true,
      artifactAvailable: item.artifactAvailable,
      sha256Verified: item.sha256Verified,
      validProvenanceMetadata: item.validProvenanceMetadata,
      freshnessOk: item.freshnessOk ?? true,
    });

    if (!gate.passed) {
      namedGaps.push(
        `Artifact ${item.artifactId || 'unknown'} failed Boolean gates: ${gate.failedGates.join(', ')}`,
      );
      continue;
    }

    const groupKey = item.independenceGroup || item.sourceId || item.artifactId;
    if (!seenGroups.has(groupKey)) {
      seenGroups.set(groupKey, item);
    }
  }

  const independentItems = Array.from(seenGroups.values());
  if (independentItems.length === 0) {
    return {
      claimId,
      evaluatorVersion: EVALUATOR_VERSION,
      classification: 'INSUFFICIENT',
      reasonCode: 'NO_GATE_VERIFIED_EVIDENCE',
      posteriorProbability: null,
      abstainedNumeric: true,
      namedGaps: namedGaps.length ? namedGaps : ['No verified supporting or contradicting artifacts'],
      independentSupportGroups: 0,
      independentContradictGroups: 0,
    };
  }

  const supports = independentItems.filter((i) => i.stance === 'supports');
  const contradicts = independentItems.filter((i) => i.stance === 'contradicts');

  // Check if all independent items carry calibrated likelihoods
  const hasCalibrated = independentItems.every(
    (i) =>
      typeof i.likelihoodSupport === 'number' &&
      typeof i.likelihoodNull === 'number' &&
      i.likelihoodSupport > 0 &&
      i.likelihoodNull > 0,
  );

  let posteriorProbability = null;
  let abstainedNumeric = true;

  if (hasCalibrated && priorProbability > 0 && priorProbability < 1) {
    let logOdds = Math.log(priorProbability / (1 - priorProbability));
    for (const item of independentItems) {
      const lr = item.likelihoodSupport / item.likelihoodNull;
      logOdds += item.stance === 'contradicts' ? -Math.log(lr) : Math.log(lr);
    }
    const odds = Math.exp(logOdds);
    posteriorProbability = Number((odds / (1 + odds)).toFixed(6));
    abstainedNumeric = false;
  }

  let classification = 'INTEGRITY_VERIFIED';
  if (supports.length > 0 && contradicts.length > 0) {
    classification = 'CONTESTED';
  } else if (supports.length > 0 && contradicts.length === 0) {
    classification = 'EVIDENCE_SUPPORTS';
  } else if (contradicts.length > 0 && supports.length === 0) {
    classification = 'CONTESTED';
  }

  return {
    claimId,
    evaluatorVersion: EVALUATOR_VERSION,
    classification,
    reasonCode: abstainedNumeric ? 'QUALITATIVE_ONLY_UNLACKING_CALIBRATED_LIKELIHOODS' : 'CALIBRATED_LOG_ODDS_COMPUTED',
    posteriorProbability,
    abstainedNumeric,
    namedGaps,
    independentSupportGroups: supports.length,
    independentContradictGroups: contradicts.length,
  };
}
