/**
 * The thin `PayPolicyPort` adapter over the generic country policy store. A port is BOUND to one instant: build it with the instant you decide at and pass the same `now` to the evaluators.
 * Every answer comes from the shared core (`evaluate`), so the Pay SDK preview gate and the runtime cannot drift apart silently (the conformance test compares them).
 */
import type { ApprovalTier, PayParameterKey, PayPolicyPort, PolicyLookup, PolicyLookupOptions, PolicyLookupReason } from '@kiorly/pay-contract/recovery';
import type { PolicyCore, PolicySet, Registry } from '../../country-policy/country-policy-core.port';
import type { SqlDb } from '../../country-policy/country-policy-db';
import { evaluateGuarded } from '../../country-policy/country-policy-evaluate';
import { loadSets } from '../../country-policy/country-policy-store';
import { PAY_DOMAINS, PAY_REGISTRIES, payDomainOfKey, type PayDomain } from './pay-policy-registry';

const ms = (s: string): number => Date.parse(s);
export interface PayPolicyScope { legalEntityId?: string; productCode?: string }

/** core reason code -> the contract's lookup reason. Unknown codes fail closed as NOT_ACTIVE. */
export function lookupReasonOf(code: string | undefined): PolicyLookupReason {
  switch (code) {
    case 'COUNTRY_UNKNOWN': case 'POLICY_NOT_FOUND': return 'NO_OVERLAY';
    case 'PARAMETER_EMPTY': return 'MISSING';
    case 'VALIDATION_RECORD_MISSING': case 'PARAMETER_UNVALIDATED': return 'UNVALIDATED';
    case 'VERSION_NOT_APPROVED': return 'NOT_ACTIVE';
    case 'VERSION_NOT_YET_EFFECTIVE': return 'NOT_YET_EFFECTIVE';
    case 'VERSION_EXPIRED': return 'EXPIRED';
    case 'VERSION_SUSPENDED': case 'PARAMETER_SUSPENDED': return 'SUSPENDED';
    case 'VERSION_CONFLICT': return 'CONFLICT';
    default: return 'NOT_ACTIVE';
  }
}

const singleKeyRegistry = (reg: Registry, key: string): Registry => ({ ...reg, operations: { [`KEY:${key}`]: { id: `KEY:${key}`, class: 'GATED', keys: [key], minScope: 'COUNTRY' } } });

/** Build a synchronous `PayPolicyPort` over already-loaded sets (pure). */
export function payPortFromSets(core: PolicyCore, setsByDomain: Readonly<Record<PayDomain, readonly PolicySet[]>>, asOf: string, scope: PayPolicyScope = {}): PayPolicyPort {
  const regs = new Map<string, Registry>();
  return {
    lookup<K extends PayParameterKey>(country: string, key: K, o: PolicyLookupOptions = {}): PolicyLookup<K> {
      if (o.now !== undefined && ms(o.now) !== ms(asOf)) return { ok: false, reason: 'NO_CLOCK', versionIds: [] };
      const domain = payDomainOfKey(key);
      let reg = regs.get(key); if (!reg) { reg = singleKeyRegistry(PAY_REGISTRIES[domain], key); regs.set(key, reg); }
      const ev = evaluateGuarded(core, reg, setsByDomain[domain], [], { operation: `KEY:${key}`, country, ...(scope.legalEntityId ? { legalEntityId: scope.legalEntityId } : {}), ...(scope.productCode ? { productCode: scope.productCode } : {}), asOf });
      const ids = ev.policyVersions.map((p) => p.versionId);
      const v = ev.values[key];
      if (ev.decision === 'ALLOWED' && v) return { ok: true, value: v.value as never, versionId: v.versionId };
      return { ok: false, reason: lookupReasonOf(ev.failClosedReason ?? ev.reasonCodes[0]), versionIds: ids };
    },
    approvalTiers(country: string): readonly ApprovalTier[] {
      // Tightening only, so read regardless of lifecycle once a version has been through validation or approval.
      const out: ApprovalTier[] = [];
      for (const s of setsByDomain.PAY_RECOVERY) {
        if (s.country !== country) continue;
        if ((s.legalEntityId && s.legalEntityId !== scope.legalEntityId) || (s.productCode && s.productCode !== scope.productCode)) continue;
        for (const b of s.versions) {
          const st = core.effectiveStateAt(PAY_REGISTRIES.PAY_RECOVERY, b, asOf);
          if (!['APPROVED', 'SCHEDULED', 'ACTIVE', 'SUSPENDED'].includes(st)) continue;
          const t = (b.version.params.find((p) => p.key === 'approval.thresholds')?.value as { tiers?: ApprovalTier[] } | null | undefined)?.tiers;
          if (Array.isArray(t)) out.push(...t);
        }
      }
      return out;
    },
  };
}

export class PayPolicyStore {
  constructor(private readonly db: SqlDb, private readonly core: PolicyCore) {}
  /** A port bound to `asOf`. Historical use: pass the decision's own instant; the log-derived answer for that instant is returned, whatever happened since. */
  async portAt(asOf: string, scope: PayPolicyScope = {}): Promise<PayPolicyPort> {
    const sets = await this.db.transaction(async (tx) => { const r = {} as Record<PayDomain, PolicySet[]>; for (const d of PAY_DOMAINS) r[d] = await loadSets(tx, { domain: d }); return r; });
    return payPortFromSets(this.core, sets, asOf, scope);
  }
  /** The port that reproduces a past decision: the policy in force at the decision's instant (a decision records `policyVersionIds` and its instant). */
  portForDecision(decidedAt: string, scope: PayPolicyScope = {}): Promise<PayPolicyPort> { return this.portAt(decidedAt, scope); }
}
