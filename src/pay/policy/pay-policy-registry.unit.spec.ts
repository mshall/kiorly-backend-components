import { OPERATION_PARAMETERS, PAY_OPERATIONS, PAY_PARAMETER_KEYS, POLICY_COUNTRIES } from '@kiorly/pay-contract/recovery';
import { PAY_ALWAYS_AVAILABLE, PAY_DOMAINS, PAY_REGISTRIES, payDomainOfKey, payKindOfKey, payOperationDomain } from './pay-policy-registry';
import { lookupReasonOf } from './pay-policy-port';

describe('Pay registry over the generic store (data only)', () => {
  it('every contract key is in exactly one domain registry, with its kind and a shape check', () => {
    for (const k of PAY_PARAMETER_KEYS) {
      const homes = PAY_DOMAINS.filter((d) => PAY_REGISTRIES[d].parameters[k]);
      expect(homes).toEqual([payDomainOfKey(k)]);
      expect(PAY_REGISTRIES[homes[0]!].parameters[k]!.kind).toBe(payKindOfKey(k));
      expect(typeof PAY_REGISTRIES[homes[0]!].parameters[k]!.validate).toBe('function');
    }
    expect(payKindOfKey('approval.thresholds')).toBe('STRUCTURAL');
    expect(PAY_PARAMETER_KEYS.filter((k) => k !== 'approval.thresholds').every((k) => payKindOfKey(k) === 'LEGAL')).toBe(true);
  });
  it('every contract operation is registered once with exactly the parameters the contract lists, all in one domain', () => {
    for (const op of PAY_OPERATIONS) {
      const need = OPERATION_PARAMETERS[op];
      const dom = payOperationDomain(op)!;
      const homes = PAY_DOMAINS.filter((d) => PAY_REGISTRIES[d].operations[op]);
      expect(homes).toEqual([dom]);
      const def = PAY_REGISTRIES[dom].operations[op]!;
      if (need === 'NOT_OFFERED') expect(def.class).toBe('NOT_OFFERED');
      else { expect(def.class).toBe('GATED'); expect(def.keys).toEqual([...need]); expect(def.requiresActivation).toBe(true); expect(need.every((k) => payDomainOfKey(k) === dom)).toBe(true); }
    }
  });
  it('release, refund, reconciliation, reports, protective hold, simulation and read-only evaluation are never gated', () => {
    for (const op of PAY_ALWAYS_AVAILABLE) for (const d of PAY_DOMAINS) if (PAY_REGISTRIES[d].operations[op]) expect(PAY_REGISTRIES[d].operations[op]!.class).toBe('ALWAYS_AVAILABLE');
    expect(PAY_ALWAYS_AVAILABLE).toEqual(expect.arrayContaining(['RELEASE_PAYOUT', 'REFUND_BEFORE_PAYOUT', 'RECONCILE', 'REPORT', 'PLACE_PROTECTIVE_HOLD']));
  });
  it('the registry carries no value and offers only the three countries of the contract', () => {
    for (const d of PAY_DOMAINS) { expect(PAY_REGISTRIES[d].countries).toEqual([...POLICY_COUNTRIES]); for (const p of Object.values(PAY_REGISTRIES[d].parameters)) expect('value' in p).toBe(false); }
  });
  it('shape checks come from the contract, not from this package', () => {
    const v = PAY_REGISTRIES.PAY_RECOVERY.parameters['recovery.eligibilityWindow']!.validate!;
    expect(v({ days: 3 })).toBe(true); expect(v({ days: -1 })).toBe(false); expect(v('x')).toBe(false);
  });
  it('maps every core reason to a contract lookup reason, failing closed on anything unknown', () => {
    expect(lookupReasonOf('COUNTRY_UNKNOWN')).toBe('NO_OVERLAY'); expect(lookupReasonOf('POLICY_NOT_FOUND')).toBe('NO_OVERLAY'); expect(lookupReasonOf('PARAMETER_EMPTY')).toBe('MISSING');
    expect(lookupReasonOf('VALIDATION_RECORD_MISSING')).toBe('UNVALIDATED'); expect(lookupReasonOf('VERSION_NOT_YET_EFFECTIVE')).toBe('NOT_YET_EFFECTIVE'); expect(lookupReasonOf('VERSION_EXPIRED')).toBe('EXPIRED');
    expect(lookupReasonOf('VERSION_SUSPENDED')).toBe('SUSPENDED'); expect(lookupReasonOf('PARAMETER_SUSPENDED')).toBe('SUSPENDED'); expect(lookupReasonOf('VERSION_CONFLICT')).toBe('CONFLICT');
    expect(lookupReasonOf('SOMETHING_NEW')).toBe('NOT_ACTIVE'); expect(lookupReasonOf(undefined)).toBe('NOT_ACTIVE');
  });
});
