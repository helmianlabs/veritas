/**
 * Hybrid Deterministic Boolean + Calibrated Log-Odds Evidence Evaluator (#1783).
 *
 * Zero generative AI calls. Mandatory Boolean gates ALWAYS run first:
 * probabilistic scores can NEVER override access denial, missing artifacts,
 * or SHA-256 integrity failures.
 */

export const EVALUATOR_VERSION = '1.1.0';

function isValidLikelihood(v) {
  return typeof v === 'number' && Number.isFinite(v) && v > 0 && v <= 1;
}

function itemStrength(item) {
  if (item.stance !== 'supports' && item.stance !== 'contradicts') return 0;
  if (isValidLikelihood(item.likelihoodSupport) && isValidLikelihood(item.likelihoodNull)) {
    return Math.abs(Math.log(item.likelihoodSupport / item.likelihoodNull));
  }
  return 0.001;
}

/**
 * Mandatory Boolean pre-gates. Fail-closed: every gate must be strictly `=== true`.
 * Truthy non-booleans (e.g. "true", 1, {}) are rejected.
 */
export function evaluateBooleanGates({
  tenantAuthorized = false,
  artifactAvailable = false,
  sha256Verified = false,
  validProvenanceMetadata = false,
  freshnessOk = false,
} = {}) {
  const gates = {
    tenantAuthorized: tenantAuthorized === true,
    artifactAvailable: artifactAvailable === true,
    sha256Verified: sha256Verified === true,
    validProvenanceMetadata: validProvenanceMetadata === true,
    freshnessOk: freshnessOk === true,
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
 * - Fail-closed tenant authorization (`tenantAuthorized === true` required).
 * - Strict Boolean gates per item (`=== true`).
 * - Deduplicates syndicated copies sharing the same `independenceGroup`, selecting the strongest item
 *   (and surfacing contradictions if a group contains conflicting stances).
 * - Neutral/unknown stances never alter posterior odds.
 * - Likelihoods must be finite numbers in (0, 1]; otherwise abstains from numeric posterior.
 */
export function evaluateClaimEvidence({
  claimId,
  tenantAuthorized = false,
  priorProbability = 0.5,
  evidenceItems = [],
} = {}) {
  if (tenantAuthorized !== true) {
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
      independentNeutralGroups: 0,
    };
  }

  const namedGaps = [];
  const seenGroups = new Map(); // groupKey -> strongest verified item
  const groupStances = new Map(); // groupKey -> Set<stance>

  for (const item of evidenceItems) {
    if (!item || typeof item !== 'object') {
      namedGaps.push('Malformed evidence item ignored');
      continue;
    }

    const gate = evaluateBooleanGates({
      tenantAuthorized: true,
      artifactAvailable: item.artifactAvailable,
      sha256Verified: item.sha256Verified,
      validProvenanceMetadata: item.validProvenanceMetadata,
      freshnessOk: item.freshnessOk === undefined ? true : item.freshnessOk,
    });

    if (!gate.passed) {
      namedGaps.push(
        `Artifact ${item.artifactId || 'unknown'} failed Boolean gates: ${gate.failedGates.join(', ')}`,
      );
      continue;
    }

    const stance =
      item.stance === 'supports' || item.stance === 'contradicts' || item.stance === 'neutral'
        ? item.stance
        : 'unknown';
    const normalized = { ...item, stance };
    const groupKey = item.independenceGroup || item.sourceId || item.artifactId;

    if (!groupStances.has(groupKey)) groupStances.set(groupKey, new Set());
    if (stance === 'supports' || stance === 'contradicts') {
      groupStances.get(groupKey).add(stance);
    }

    const existing = seenGroups.get(groupKey);
    if (!existing || itemStrength(normalized) > itemStrength(existing)) {
      seenGroups.set(groupKey, normalized);
    }
  }

  for (const [groupKey, stances] of groupStances.entries()) {
    if (stances.has('supports') && stances.has('contradicts')) {
      namedGaps.push(`Contradictory stances within independenceGroup ${groupKey}`);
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
      independentNeutralGroups: 0,
    };
  }

  const supports = independentItems.filter((i) => i.stance === 'supports');
  const contradicts = independentItems.filter((i) => i.stance === 'contradicts');
  const neutrals = independentItems.filter((i) => i.stance === 'neutral' || i.stance === 'unknown');
  const directional = [...supports, ...contradicts];

  const validPrior =
    typeof priorProbability === 'number' &&
    Number.isFinite(priorProbability) &&
    priorProbability > 0 &&
    priorProbability < 1;

  const hasCalibrated =
    directional.length > 0 &&
    directional.every(
      (i) => isValidLikelihood(i.likelihoodSupport) && isValidLikelihood(i.likelihoodNull),
    );

  let posteriorProbability = null;
  let abstainedNumeric = true;

  if (hasCalibrated && validPrior) {
    let logOdds = Math.log(priorProbability / (1 - priorProbability));
    for (const item of directional) {
      const lr = item.likelihoodSupport / item.likelihoodNull;
      logOdds += item.stance === 'contradicts' ? -Math.log(lr) : Math.log(lr);
    }
    const clamped = Math.max(-50, Math.min(50, logOdds));
    const odds = Math.exp(clamped);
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
    independentNeutralGroups: neutrals.length,
  };
}
