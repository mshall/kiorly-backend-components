import type {
  ProviderAvailabilityPolicy, ProviderAvailabilityReasonCode, ProviderAvailabilityResult, ProviderAvailabilitySnapshot,
  ProviderOperatingMode, ProviderOperationClass, ProviderPolicyDimension, ProviderPolicyLevel,
} from '@kiorly/contracts';

/** D-AR PMA (AH-C3 slice 2, U2): pure, deterministic evaluator. No I/O, no Marketplace import. */

export interface ProviderAvailabilityEvaluationContext {
  country: string; region?: string; product: string; providerOrgId?: string; branchId?: string; capability?: string;
  mode: ProviderOperatingMode; operationClass: ProviderOperationClass; at: string;
}
export interface ProviderAvailabilityFacts {
  supply?: number; complianceEligible?: boolean; licenceValid?: boolean; capabilityReady?: boolean; commercialAuthorized?: boolean;
}
export interface ProviderAvailabilityEvaluation {
  effectiveAvailability: ProviderAvailabilityResult;
  reasonCodes: ProviderAvailabilityReasonCode[];
  sourcePolicyVersion: number;
  restrictions: { kind: string; params?: Record<string, unknown> }[];
  retryability: { retryable: boolean; kind: 'NONE' | 'AFTER_PROJECTION_REFRESH' | 'AFTER_WINDOW' | 'AFTER_CONDITION_FIXED'; retryAfterSeconds?: number };
}

const LEVEL_ORDER: Record<ProviderPolicyLevel, number> = { GLOBAL: 0, COUNTRY: 1, REGION: 2, PRODUCT: 3, PROVIDER_ORG: 4, BRANCH: 5, CAPABILITY: 6 };
const RESTRICTIVE: ProviderPolicyDimension[] = ['SUSPENSION', 'MAINTENANCE', 'EMERGENCY', 'COMPLIANCE_REQUIREMENT', 'LICENSING_REQUIREMENT'];
const ENABLEMENT: ProviderPolicyDimension[] = ['COUNTRY_ENABLEMENT', 'PRODUCT_AVAILABILITY'];
const MARKETPLACE_MODES: string[] = ['MARKETPLACE_DISCOVERY', 'MARKETPLACE_BOOKING', 'COMMERCIALLY_LAUNCHED_MARKETPLACE'];

const inWindow = (p: ProviderAvailabilityPolicy, at: number) => {
  const from = Date.parse(p.effectiveFrom); const to = p.effectiveTo ? Date.parse(p.effectiveTo) : Number.POSITIVE_INFINITY;
  return Number.isFinite(from) && from <= at && at < to;
};
const scopeMatches = (p: ProviderAvailabilityPolicy, c: ProviderAvailabilityEvaluationContext) =>
  (!p.scope.country || p.scope.country === c.country) && (!p.scope.region || p.scope.region === c.region) &&
  (!p.scope.product || p.scope.product === c.product) && (!p.scope.providerOrgId || p.scope.providerOrgId === c.providerOrgId) &&
  (!p.scope.branchId || p.scope.branchId === c.branchId) && (!p.scope.capability || p.scope.capability === c.capability);

function selected(set: ProviderAvailabilitySnapshot, c: ProviderAvailabilityEvaluationContext): ProviderAvailabilityPolicy[] {
  const at = Date.parse(c.at); const latest = new Map<string, ProviderAvailabilityPolicy>();
  for (const p of set.policies) {
    if (p.status !== 'ACTIVE' || !inWindow(p, at)) continue;
    if (!p.modes.includes(c.mode)) continue;
    if (p.operationClasses && !p.operationClasses.includes(c.operationClass)) continue;
    if (!scopeMatches(p, c)) continue;
    const cur = latest.get(p.policyId);
    if (!cur || p.version > cur.version) latest.set(p.policyId, p);
  }
  return [...latest.values()];
}
const rank = (a: ProviderAvailabilityPolicy, b: ProviderAvailabilityPolicy) =>
  LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level] || Date.parse(a.effectiveFrom) - Date.parse(b.effectiveFrom) ||
  a.version - b.version || a.policyId.localeCompare(b.policyId);

export function evaluateProviderAvailability(set: ProviderAvailabilitySnapshot | null | undefined, c: ProviderAvailabilityEvaluationContext, facts: ProviderAvailabilityFacts = {}): ProviderAvailabilityEvaluation {
  const base = { sourcePolicyVersion: set?.setVersion ?? 0, restrictions: [] as { kind: string; params?: Record<string, unknown> }[] };
  if (!set || !Array.isArray(set.policies) || !Number.isFinite(Date.parse(c.at))) {
    return { ...base, effectiveAvailability: 'UNKNOWN_FAIL_CLOSED', reasonCodes: ['POLICY_UNKNOWN_FAIL_CLOSED'], retryability: { retryable: true, kind: 'AFTER_PROJECTION_REFRESH' } };
  }
  const rows = selected(set, c);
  const reasons: ProviderAvailabilityReasonCode[] = [];
  for (const r of [...rows].filter((x) => RESTRICTIVE.includes(x.dimension)).sort(rank)) {
    if (r.effect === 'DENY') { reasons.push(r.reasonCode); continue; }
    if (r.effect === 'REQUIRE') {
      const ok = r.dimension === 'COMPLIANCE_REQUIREMENT' ? facts.complianceEligible === true
        : r.dimension === 'LICENSING_REQUIREMENT' ? facts.licenceValid === true : true;
      if (!ok) reasons.push(r.reasonCode);
    }
  }
  if (reasons.length) return { ...base, effectiveAvailability: 'UNAVAILABLE', reasonCodes: reasons, retryability: { retryable: false, kind: 'AFTER_CONDITION_FIXED' } };

  for (const dim of ENABLEMENT) {
    const dimRows = rows.filter((x) => x.dimension === dim).sort(rank);
    if (!dimRows.length) { reasons.push(dim === 'COUNTRY_ENABLEMENT' ? 'COUNTRY_NOT_ENABLED' : 'PRODUCT_NOT_AVAILABLE'); continue; }
    const top = dimRows[dimRows.length - 1];
    if (top.effect === 'DENY') { reasons.push(top.reasonCode); continue; }
    // ENABLE at the most specific level: a less-specific DENY holds in every mode except the allow-list modes.
    const lessSpecificDeny = dimRows.find((x) => x.effect === 'DENY' && LEVEL_ORDER[x.level] < LEVEL_ORDER[top.level]);
    if (lessSpecificDeny && c.mode !== 'RESTRICTED_PILOT' && c.mode !== 'INTERNAL_TESTING') reasons.push(lessSpecificDeny.reasonCode);
  }
  for (const r of rows.filter((x) => x.dimension === 'SUPPLY_THRESHOLD' && x.effect === 'REQUIRE').sort(rank)) {
    const min = Number((r.params as { minSupply?: number } | undefined)?.minSupply ?? 0);
    if ((facts.supply ?? 0) < min) reasons.push(r.reasonCode);
  }
  for (const r of rows.filter((x) => x.dimension === 'CAPABILITY_REQUIREMENT' && x.effect === 'REQUIRE').sort(rank)) {
    if (facts.capabilityReady !== true) reasons.push(r.reasonCode);
  }
  if (rows.some((x) => x.dimension === 'COMMERCIAL_REQUIREMENT' && x.effect === 'REQUIRE') && facts.commercialAuthorized !== true) {
    reasons.push('COMMERCIAL_NOT_AUTHORIZED');
  }
  if (reasons.length) return { ...base, effectiveAvailability: 'UNAVAILABLE', reasonCodes: reasons, retryability: { retryable: false, kind: 'AFTER_CONDITION_FIXED' } };
  if (MARKETPLACE_MODES.includes(c.mode)) {
    return { ...base, effectiveAvailability: 'ELIGIBLE_PENDING_MARKETPLACE_AUTHORIZATION', reasonCodes: ['MARKETPLACE_AUTHORIZATION_PENDING'], retryability: { retryable: false, kind: 'NONE' } };
  }
  return { ...base, effectiveAvailability: 'AVAILABLE', reasonCodes: [], retryability: { retryable: false, kind: 'NONE' } };
}
