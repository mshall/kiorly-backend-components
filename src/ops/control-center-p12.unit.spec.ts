import { describe, expect, it } from '@jest/globals';
import {
  allowedMarketsForRoles,
  assertJitSecondPerson,
  assertMarketAllowed,
  assertNotSelfJitGrant,
  deploymentSupportedMarkets,
  planJitRoles,
  shouldEnforceCountryScope,
  simulateCommercial,
} from './control-center-p12';
import { isControlCenterBreakGlass } from './control-center-migration';

describe('Control Center P1/P2 helpers', () => {
  it('country ABAC: deployment env ≠ seat authorization (ops stays EG-only)', () => {
    const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };
    expect(deploymentSupportedMarkets(env)).toEqual(['EG', 'SA', 'AE']);
    expect(allowedMarketsForRoles([], env)).toEqual(['EG']);
    expect(allowedMarketsForRoles(['ops_admin'], env)).toEqual(['EG']);
    expect(allowedMarketsForRoles(['marketplace_super_admin', 'finance'], env)).toEqual(['EG']);
    expect(allowedMarketsForRoles(['platform_owner'], env)).toEqual(['EG', 'SA', 'AE']);
    expect(allowedMarketsForRoles(['super_admin'], env)).toEqual(['EG', 'SA', 'AE']);
    expect(assertMarketAllowed(['EG'], 'EG')).toEqual({ ok: true, market: 'EG' });
    expect(assertMarketAllowed(['EG'], 'SA').ok).toBe(false);
    expect(assertMarketAllowed(['EG'], undefined).ok).toBe(true);
  });

  it('country scope runs on admin surfaces even without a market header', () => {
    expect(shouldEnforceCountryScope({ marketHeader: undefined, administrative: true })).toBe(true);
    expect(shouldEnforceCountryScope({ marketHeader: '', administrative: true })).toBe(true);
    expect(shouldEnforceCountryScope({ marketHeader: undefined, administrative: false })).toBe(false);
    expect(shouldEnforceCountryScope({ marketHeader: 'SA', administrative: false })).toBe(true);
  });

  it('JIT only allows product-super seats; legacy broad roles are refused (R-01×R-09)', () => {
    expect(planJitRoles(['marketplace_super_admin'])).toEqual({ roles: ['marketplace_super_admin'] });
    expect(planJitRoles(['business_super_admin'])).toEqual({ roles: ['business_super_admin'] });
    expect(planJitRoles(['ops_admin'])).toHaveProperty('invalid');
    expect(planJitRoles(['finance'])).toHaveProperty('invalid');
    expect(planJitRoles(['support'])).toHaveProperty('invalid');
    expect(planJitRoles(['growth_admin'])).toHaveProperty('invalid');
    expect(planJitRoles(['patient'])).toHaveProperty('invalid');
    expect(planJitRoles([])).toHaveProperty('invalid');
  });

  it('JIT self-grant and second-person approval denials', () => {
    expect(assertNotSelfJitGrant('a', 'a').ok).toBe(false);
    expect(assertNotSelfJitGrant('a', 'b').ok).toBe(true);
    expect(assertJitSecondPerson('grantee', 'maker', 'grantee').ok).toBe(false);
    expect(assertJitSecondPerson('maker', 'maker', 'grantee').ok).toBe(false);
    expect(assertJitSecondPerson('approver', 'maker', 'grantee').ok).toBe(true);
  });

  it('JIT helpers: break-glass detection + never self-grant (PAM path uses these)', () => {
    // Direct P12 grantJit writers removed — ControlCenterJitService owns minting after approve/activate.
    const owner = { sub: 'owner_1', roles: ['platform_owner'] };
    const support = { sub: 'agent_1', roles: ['support'] };
    expect(isControlCenterBreakGlass(owner.roles)).toBe(true);
    expect(isControlCenterBreakGlass(support.roles)).toBe(false);
    expect(assertNotSelfJitGrant(owner.sub, owner.sub).ok).toBe(false);
    expect(assertNotSelfJitGrant(owner.sub, 'agent_2').ok).toBe(true);
    expect(assertNotSelfJitGrant(support.sub, support.sub).ok).toBe(false);
  });

  it('commercial simulation never claims live money', () => {
    const r = simulateCommercial({ currentMrrMinor: 1000, proposedMrrMinor: 1500, commissionBps: 500, bookingsPerMonth: 10 });
    expect(r.mode).toBe('SIMULATED');
    expect(r.deltaMrrMinor).toBe(500);
    expect(r.notes.some((n) => n.includes('SIMULATED'))).toBe(true);
    expect(r.ecosystem).toBeDefined();
    expect(r.currency).toBe('EGP');
  });
});
