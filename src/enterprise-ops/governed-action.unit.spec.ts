import { describe, expect, it } from '@jest/globals';
import {
  actionContentHash,
  decideApprove,
  decideRequest,
  GOVERNED_ACTIONS,
  rolesMayAct,
} from './governed-action';
import { enterpriseDomainEnabled } from './enterprise-ops-flags';
import { marketingGuardSweep } from './marketing-ops';
import { delegationWindow } from './access-governance-ops';

describe('enterprise-ops governed actions', () => {
  it('catalogue covers WS4 action families', () => {
    const types = new Set(GOVERNED_ACTIONS.map((a) => a.type));
    expect(types.has('registry.verify')).toBe(true);
    expect(types.has('patient.suspend')).toBe(true);
    expect(types.has('trust_safety.pause_partner')).toBe(true);
    expect(types.has('config.change')).toBe(true);
  });

  it('maker-checker refuses self-approve', () => {
    const now = new Date('2026-12-14T10:00:00Z');
    const expires = new Date('2026-12-15T10:00:00Z');
    const row = {
      id: 'ga1',
      actionType: 'patient.revoke_sessions',
      status: 'PENDING_APPROVAL',
      productScope: 'marketplace',
      targetType: 'PATIENT_ACCOUNT',
      targetRef: 'acct_x',
      payload: {},
      requestedBy: 'sub_a',
      requiredApprovals: 1,
      approvals: [],
      contentHash: actionContentHash({
        actionType: 'patient.revoke_sessions',
        targetType: 'PATIENT_ACCOUNT',
        targetRef: 'acct_x',
        payload: {},
        productScope: 'marketplace',
        market: 'EG',
      }),
      expiresAt: expires,
    };
    const v = decideApprove({ sub: 'sub_a', roles: ['ops_admin'] }, row, { now });
    expect(v.ok).toBe(false);
    if (!v.ok) expect(v.code).toBe('MAKER_CHECKER_SAME_PRINCIPAL');
  });

  it('request requires a substantive reason', () => {
    const v = decideRequest(['ops_admin'], {
      actionType: 'registry.verify',
      targetType: 'ORGANIZATION',
      targetRef: 'org_1',
      productScope: 'global',
      reason: 'short',
    });
    expect(v.ok).toBe(false);
  });

  it('enterprise domain flags default off', () => {
    expect(enterpriseDomainEnabled('registry', {})).toBe(false);
    expect(enterpriseDomainEnabled('registry', { CONTROL_CENTER_REGISTRY_LIFECYCLE_ENABLED: 'true' })).toBe(true);
  });

  it('marketing guard flags live campaigns without approval hash', () => {
    const g = marketingGuardSweep([{ id: 'c1', name: 'X', status: 'ACTIVE', approvedPayloadHash: null }]);
    expect(g.violationCount).toBe(1);
  });

  it('delegation window capped at 30 days', () => {
    const ok = delegationWindow(new Date(Date.now() + 7 * 86_400_000));
    const bad = delegationWindow(new Date(Date.now() + 40 * 86_400_000));
    expect(ok.ok).toBe(true);
    expect(bad.ok).toBe(false);
  });

  it('product supers stay in their workspace gate', () => {
    expect(rolesMayAct(['marketplace_super_admin'], ['marketplace_super_admin'], 'marketplace')).toBe(true);
    expect(rolesMayAct(['marketplace_super_admin'], ['marketplace_super_admin'], 'business')).toBe(false);
  });
});