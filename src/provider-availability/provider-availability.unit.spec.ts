import { evaluateProviderAvailability, applyProviderAvailabilitySnapshot, providerProjectionState, emergencyEpochAdvanced } from './index';
import type { ProviderAvailabilityPolicy, ProviderAvailabilitySnapshot } from '@kiorly/contracts';

const AT = '2026-12-25T00:00:00.000Z';
const p = (o: Partial<ProviderAvailabilityPolicy> & { policyId: string; dimension: ProviderAvailabilityPolicy['dimension'] }): ProviderAvailabilityPolicy => ({
  version: 1, setVersion: 1, scope: {}, level: 'COUNTRY', modes: ['STANDALONE_BUSINESS_OPERATION'], effect: 'ENABLE',
  effectiveFrom: '2026-01-01T00:00:00.000Z', status: 'ACTIVE', reasonCode: 'COUNTRY_NOT_ENABLED', authorRef: 'a', createdAt: '2026-01-01T00:00:00.000Z', ...o,
} as ProviderAvailabilityPolicy);
const snap = (policies: ProviderAvailabilityPolicy[]): ProviderAvailabilitySnapshot => ({ contractId: 'provider.availability.v1', setVersion: 7, emergencyEpoch: 0, generatedAt: AT, policies });
const ctx = (o: Record<string, unknown> = {}) => ({ country: 'EG', product: 'CLINIC', mode: 'STANDALONE_BUSINESS_OPERATION' as const, operationClass: 'C0' as const, at: AT, ...o }) as any;
const COUNTRY = p({ policyId: 'c1', dimension: 'COUNTRY_ENABLEMENT', scope: { country: 'EG' }, reasonCode: 'COUNTRY_NOT_ENABLED', modes: ['STANDALONE_BUSINESS_OPERATION', 'MARKETPLACE_DISCOVERY'] });
const PRODUCT = p({ policyId: 'p1', dimension: 'PRODUCT_AVAILABILITY', level: 'PRODUCT', scope: { country: 'EG', product: 'CLINIC' }, reasonCode: 'PRODUCT_NOT_AVAILABLE', modes: ['STANDALONE_BUSINESS_OPERATION', 'MARKETPLACE_DISCOVERY'] });

describe('PMA evaluator (D-AR, AH-C3 slice 2, U2)', () => {
  it('no snapshot => UNKNOWN_FAIL_CLOSED', () => {
    expect(evaluateProviderAvailability(null, ctx()).effectiveAvailability).toBe('UNKNOWN_FAIL_CLOSED');
  });
  it('everything passes => AVAILABLE (standalone)', () => {
    expect(evaluateProviderAvailability(snap([COUNTRY, PRODUCT]), ctx()).effectiveAvailability).toBe('AVAILABLE');
  });
  it('everything passes in a Marketplace mode => ELIGIBLE_PENDING_MARKETPLACE_AUTHORIZATION only', () => {
    const r = evaluateProviderAvailability(snap([COUNTRY, PRODUCT]), ctx({ mode: 'MARKETPLACE_DISCOVERY' }));
    expect(r.effectiveAvailability).toBe('ELIGIBLE_PENDING_MARKETPLACE_AUTHORIZATION');
    expect(r.effectiveAvailability).not.toBe('AVAILABLE');
  });
  it('no country row => COUNTRY_NOT_ENABLED', () => {
    const r = evaluateProviderAvailability(snap([PRODUCT]), ctx());
    expect(r.effectiveAvailability).toBe('UNAVAILABLE');
    expect(r.reasonCodes).toContain('COUNTRY_NOT_ENABLED');
  });
  it('global compliance DENY wins over a branch ENABLE (restrictive wins)', () => {
    const deny = p({ policyId: 'g1', dimension: 'COMPLIANCE_REQUIREMENT', level: 'GLOBAL', effect: 'DENY', reasonCode: 'COMPLIANCE_NOT_ELIGIBLE' });
    const branch = p({ policyId: 'b1', dimension: 'COUNTRY_ENABLEMENT', level: 'BRANCH', scope: { country: 'EG', branchId: 'br1' }, effect: 'ENABLE' });
    const r = evaluateProviderAvailability(snap([COUNTRY, PRODUCT, deny, branch]), ctx({ branchId: 'br1' }));
    expect(r.effectiveAvailability).toBe('UNAVAILABLE');
    expect(r.reasonCodes).toContain('COMPLIANCE_NOT_ELIGIBLE');
  });
  it('org suspension wins over a capability ENABLE', () => {
    const sus = p({ policyId: 's1', dimension: 'SUSPENSION', level: 'PROVIDER_ORG', scope: { country: 'EG', providerOrgId: 'org1' }, effect: 'DENY', reasonCode: 'OPERATIONAL_SUSPENSION' });
    const cap = p({ policyId: 'k1', dimension: 'COUNTRY_ENABLEMENT', level: 'CAPABILITY', scope: { country: 'EG', capability: 'booking.internal' }, effect: 'ENABLE' });
    const r = evaluateProviderAvailability(snap([COUNTRY, PRODUCT, sus, cap]), ctx({ providerOrgId: 'org1', capability: 'booking.internal' }));
    expect(r.effectiveAvailability).toBe('UNAVAILABLE');
    expect(r.reasonCodes).toContain('OPERATIONAL_SUSPENSION');
  });
  it('country DENY enablement + org ENABLE: denied standalone, allowed only in RESTRICTED_PILOT/INTERNAL_TESTING', () => {
    const deny = p({ policyId: 'c2', dimension: 'COUNTRY_ENABLEMENT', scope: { country: 'EG' }, effect: 'DENY', reasonCode: 'COUNTRY_NOT_ENABLED', modes: ['STANDALONE_BUSINESS_OPERATION', 'RESTRICTED_PILOT'] });
    const org = p({ policyId: 'o1', dimension: 'COUNTRY_ENABLEMENT', level: 'PROVIDER_ORG', scope: { country: 'EG', providerOrgId: 'org1' }, effect: 'ENABLE', modes: ['STANDALONE_BUSINESS_OPERATION', 'RESTRICTED_PILOT'] });
    const s = snap([deny, org, { ...PRODUCT, modes: ['STANDALONE_BUSINESS_OPERATION', 'RESTRICTED_PILOT'] }]);
    expect(evaluateProviderAvailability(s, ctx({ providerOrgId: 'org1' })).effectiveAvailability).toBe('UNAVAILABLE');
    expect(evaluateProviderAvailability(s, ctx({ providerOrgId: 'org1', mode: 'RESTRICTED_PILOT' })).effectiveAvailability).toBe('AVAILABLE');
  });
  it('licence missing => LICENSE_NOT_VERIFIED', () => {
    const lic = p({ policyId: 'l1', dimension: 'LICENSING_REQUIREMENT', effect: 'REQUIRE', reasonCode: 'LICENSE_NOT_VERIFIED' });
    expect(evaluateProviderAvailability(snap([COUNTRY, PRODUCT, lic]), ctx(), { licenceValid: false }).reasonCodes).toContain('LICENSE_NOT_VERIFIED');
  });
  it('supply below threshold => SUPPLY_BELOW_THRESHOLD; commercial missing => COMMERCIAL_NOT_AUTHORIZED', () => {
    const sup = p({ policyId: 'su', dimension: 'SUPPLY_THRESHOLD', effect: 'REQUIRE', reasonCode: 'SUPPLY_BELOW_THRESHOLD', params: { minSupply: 3 } });
    expect(evaluateProviderAvailability(snap([COUNTRY, PRODUCT, sup]), ctx(), { supply: 2 }).reasonCodes).toContain('SUPPLY_BELOW_THRESHOLD');
    const com = p({ policyId: 'co', dimension: 'COMMERCIAL_REQUIREMENT', effect: 'REQUIRE', reasonCode: 'COMMERCIAL_NOT_AUTHORIZED' });
    expect(evaluateProviderAvailability(snap([COUNTRY, PRODUCT, com]), ctx(), { commercialAuthorized: false }).reasonCodes).toContain('COMMERCIAL_NOT_AUTHORIZED');
  });
  it('deterministic: policy input order does not change the result', () => {
    const rows = [COUNTRY, PRODUCT, p({ policyId: 'g1', dimension: 'COMPLIANCE_REQUIREMENT', level: 'GLOBAL', effect: 'DENY', reasonCode: 'COMPLIANCE_NOT_ELIGIBLE' }), p({ policyId: 'm1', dimension: 'MAINTENANCE', effect: 'DENY', reasonCode: 'MAINTENANCE_MODE' })];
    const a = evaluateProviderAvailability(snap(rows), ctx());
    const b = evaluateProviderAvailability(snap([...rows].reverse()), ctx());
    expect(a).toEqual(b);
    expect(a.effectiveAvailability).toBe('UNAVAILABLE');
  });
  it('projection: anti-rollback, cache states and emergency epoch', () => {
    const s1 = snap([]); const s2 = { ...snap([]), setVersion: 8 };
    const a = applyProviderAvailabilitySnapshot(null, s1, 1000);
    expect(applyProviderAvailabilitySnapshot(a, s1, 2000)).toBe(a); // same setVersion keeps the applied projection
    expect(applyProviderAvailabilitySnapshot(a, s2, 2000)!.snapshot.setVersion).toBe(8);
    expect(providerProjectionState(null, 0).cacheState).toBe('COLD');
    expect(providerProjectionState(a, 1000 + 10_000).cacheState).toBe('FRESH');
    expect(providerProjectionState(a, 1000 + 3600_000).cacheState).toBe('STALE');
    expect(providerProjectionState(a, 1000 + 25 * 3600_000).cacheState).toBe('EXPIRED');
    expect(emergencyEpochAdvanced(a, 1)).toBe(true);
    expect(emergencyEpochAdvanced(a, 0)).toBe(false);
  });
});
