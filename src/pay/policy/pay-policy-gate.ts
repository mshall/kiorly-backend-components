import type { PolicyEvaluation } from '../../country-policy/country-policy-core.port';
import type { CountryPolicyService } from '../../country-policy/country-policy.service';
import { payOperationDomain } from './pay-policy-registry';

export interface PayGateContext { now?: string; legalEntityId?: string; productCode?: string }
export interface PayGateDecision { allowed: boolean; evaluation: PolicyEvaluation; policyVersionIds: string[]; evaluationId: string }

/** Typed refusal for a gated operation: only that operation stops; the caller does nothing else and never substitutes a value. */
export class PolicyInactiveError extends Error {
  readonly code = 'POLICY_INACTIVE';
  constructor(readonly operation: string, readonly country: string, readonly reasons: readonly string[], readonly missing: readonly string[], readonly evaluationId: string) { super(`POLICY_INACTIVE: ${operation} (${country}) ${reasons.join(',')}`); this.name = 'PolicyInactiveError'; }
}

/**
 * The legal gate for Pay operations over the store. GATED operations are allowed only when every parameter they need is operational for the country AND the operation is commercially activated;
 * ALWAYS_AVAILABLE operations never read the store; an unknown operation or a store failure blocks the asking operation only.
 */
export class PayPolicyGate {
  constructor(private readonly svc: CountryPolicyService) {}
  async evaluate(operation: string, country: string, c: PayGateContext = {}): Promise<PayGateDecision> {
    const domain = payOperationDomain(operation) ?? 'PAY_RECOVERY';
    const ev = await this.svc.evaluate(domain, { operation, country, ...(c.legalEntityId ? { legalEntityId: c.legalEntityId } : {}), ...(c.productCode ? { productCode: c.productCode } : {}), ...(c.now ? { asOf: c.now } : {}) });
    return { allowed: ev.decision === 'ALLOWED' || ev.decision === 'ALWAYS_AVAILABLE', evaluation: ev, policyVersionIds: ev.policyVersions.map((p) => p.versionId), evaluationId: ev.evaluationId };
  }
  async assertAllowed(operation: string, country: string, c: PayGateContext = {}): Promise<PayGateDecision> {
    const d = await this.evaluate(operation, country, c);
    if (!d.allowed) throw new PolicyInactiveError(operation, country, d.evaluation.reasonCodes, d.evaluation.missing, d.evaluationId);
    return d;
  }
}
