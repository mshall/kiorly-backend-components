/**
 * R11-02 — Activity Policy resource ABAC pure helpers.
 */
import { describe, expect, it } from '@jest/globals';
import type { RoleAssignment } from '../auth/assignments-public';
import {
  activityPolicyScopeFor,
  activityPolicyScopeWhere,
  assertActivityPolicyAccess,
  resolveActivityPolicyMarkets,
} from './control-center-activity-policy-scope';

const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };

const seat = (over: Partial<RoleAssignment> = {}): RoleAssignment => ({
  role: 'kiorly_ops',
  productScope: 'business',
  countries: ['EG'],
  verticals: ['*'],
  status: 'ACTIVE',
  source: 'claim',
  ...over,
});

describe('R11-02 Activity Policy resource ABAC', () => {
  it('SA-only seat cannot authorize EG policy mutations; omitted market filter never broadens', () => {
    const principal = {
      roles: ['kiorly_ops'],
      assignments: [seat({ countries: ['SA'] })],
    };
    expect(resolveActivityPolicyMarkets({ principal, env })).toEqual(['SA']);
    expect(resolveActivityPolicyMarkets({ principal, requestedMarket: 'EG', env })).toEqual([]);

    const deny = assertActivityPolicyAccess({
      principal,
      action: 'write',
      market: 'EG',
      vertical: 'CLINIC',
      env,
    });
    expect(deny.ok).toBe(false);

    const ok = assertActivityPolicyAccess({
      principal,
      action: 'write',
      market: 'SA',
      vertical: 'CLINIC',
      env,
    });
    expect(ok.ok).toBe(true);
  });

  it('list where fails closed when covering seats are empty', () => {
    const principal = {
      roles: ['kiorly_ops'],
      assignments: [seat({ productScope: 'marketplace', countries: ['EG'] })],
    };
    const scope = activityPolicyScopeFor(principal, { action: 'read', env });
    expect(scope.tuples).toEqual([]);
    expect(activityPolicyScopeWhere(scope)).toEqual({ id: '__none__' });
  });

  it('does not combine Business×EG with Marketplace×SA into Business×SA', () => {
    const principal = {
      roles: ['kiorly_ops', 'marketing'],
      assignments: [
        seat({ role: 'kiorly_ops', productScope: 'business', countries: ['EG'] }),
        seat({ role: 'marketing', productScope: 'marketplace', countries: ['SA'] }),
      ],
    };
    expect(resolveActivityPolicyMarkets({ principal, requestedMarket: 'SA', env })).toEqual([]);
    expect(resolveActivityPolicyMarkets({ principal, env })).toEqual(['EG']);
  });
});
