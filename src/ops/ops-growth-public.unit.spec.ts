import * as growth from './ops-growth-public';
import * as opsPublic from './ops-public';

describe('ops-growth-public (W433): the surface of the marketplace-owned growth module', () => {
  it('exports what the moved services build on', () => {
    for (const k of ['OpsModule', 'ControlCenterCustomerSuccessService', 'ACTIVITY_SIGNAL_PORT', 'ACTIVITY_POLICY_PORT', 'ProductPartnerReadClient', 'validateThresholds', 'csScopeFor', 'RESOURCE_PRODUCT']) {
      expect((growth as Record<string, unknown>)[k]).toBeDefined();
    }
  });
  it('ops-public (what the provider service imports) does not carry OpsModule or the follow-up and policy services', () => {
    const keys = Object.keys(opsPublic);
    expect(keys).not.toContain('OpsModule');
    expect(keys.filter((k) => /FollowupService|ActivityPolicyService/.test(k))).toEqual([]);
  });
});
