/**
 * Pay as a REGISTRY over the generic country policy store (data only; no store, no lifecycle, no evaluator here). Parameter keys and operation requirements come from
 * `@kiorly/pay-contract` (the single source); this file only assigns each key to a store domain and a parameter kind. No legal, accounting or commercial value is supplied anywhere.
 */
import { OPERATION_PARAMETERS, PAY_OPERATIONS, PAY_PARAMETER_KEYS, POLICY_COUNTRIES, validateParameterValue, type PayOperation, type PayParameterKey } from '@kiorly/pay-contract/recovery';
import type { OperationDef, ParameterDef, Registry } from '../../country-policy/country-policy-core.port';

export const PAY_DOMAINS = ['PAY_RECOVERY', 'PAY_HOLDS'] as const;
export type PayDomain = (typeof PAY_DOMAINS)[number];

/** Hold parameters live in PAY_HOLDS; recovery, reserve, offset and approval parameters in PAY_RECOVERY. */
export const payDomainOfKey = (key: string): PayDomain => (key.startsWith('hold.') ? 'PAY_HOLDS' : 'PAY_RECOVERY');

/** Everything is LEGAL (counsel must validate) except the tightening-only approval tiers, which need governance approval only. A reclassification is a one-line change here. */
export const payKindOfKey = (key: string): ParameterDef['kind'] => (key === 'approval.thresholds' ? 'STRUCTURAL' : 'LEGAL');

/** Operations that are NEVER locked by policy state: lawful release and refund, reconciliation, reports, protective hold placement with a human-set review date, simulation, read-only evaluation. */
export const PAY_ALWAYS_AVAILABLE = ['RELEASE_PAYOUT', 'REFUND_BEFORE_PAYOUT', 'RECONCILE', 'REPORT', 'PLACE_PROTECTIVE_HOLD', 'SIMULATE', 'EVALUATE_READ_ONLY'] as const;

export function payOperationDomain(op: string): PayDomain | undefined {
  if ((PAY_ALWAYS_AVAILABLE as readonly string[]).includes(op)) return 'PAY_RECOVERY';
  const keys = (PAY_OPERATIONS as readonly string[]).includes(op) ? OPERATION_PARAMETERS[op as PayOperation] : undefined;
  if (keys === undefined) return undefined;
  return keys === 'NOT_OFFERED' ? 'PAY_RECOVERY' : payDomainOfKey(keys[0]!);
}

function build(domain: PayDomain): Registry {
  const parameters: Record<string, ParameterDef> = {};
  for (const k of PAY_PARAMETER_KEYS) if (payDomainOfKey(k) === domain) parameters[k] = { key: k, kind: payKindOfKey(k), validate: (v) => validateParameterValue(k as PayParameterKey, v).length === 0 };
  const operations: Record<string, OperationDef> = {};
  for (const op of PAY_OPERATIONS) {
    const keys = OPERATION_PARAMETERS[op];
    if (keys === 'NOT_OFFERED') { if (domain === 'PAY_RECOVERY') operations[op] = { id: op, class: 'NOT_OFFERED', keys: [] }; continue; }
    if (payDomainOfKey(keys[0]!) === domain) operations[op] = { id: op, class: 'GATED', keys: [...keys], requiresActivation: true, minScope: 'COUNTRY' };
  }
  for (const op of PAY_ALWAYS_AVAILABLE) operations[op] = { id: op, class: 'ALWAYS_AVAILABLE', keys: [] };
  return Object.freeze({ countries: [...POLICY_COUNTRIES], parameters: Object.freeze(parameters), operations: Object.freeze(operations) });
}
export const PAY_REGISTRIES: Readonly<Record<PayDomain, Registry>> = Object.freeze({ PAY_RECOVERY: build('PAY_RECOVERY'), PAY_HOLDS: build('PAY_HOLDS') });
