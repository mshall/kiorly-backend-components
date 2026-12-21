/**
 * R11-02 — Provider Follow-up resource ABAC pure helpers.
 */
import { describe, expect, it } from '@jest/globals';
import type { RoleAssignment } from '../auth/assignments-public';
import {
  assertFollowupAccess,
  followupRuleInScope,
  followupScopeFor,
  resolveFollowupMarkets,
} from './control-center-provider-followup-scope';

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

describe('R11-02 Provider Follow-up resource ABAC', () => {
  it('cross-market evaluate is denied for EG-only seat', () => {
    const principal = { roles: ['kiorly_ops'], assignments: [seat()] };
    expect(resolveFollowupMarkets({ principal, env })).toEqual(['EG']);
    expect(assertFollowupAccess({ principal, action: 'write', market: 'SA', env }).ok).toBe(false);
    expect(assertFollowupAccess({ principal, action: 'write', market: 'EG', env }).ok).toBe(true);
  });

  it('rules scoped to out-of-seat markets are filtered out', () => {
    const principal = { roles: ['kiorly_ops'], assignments: [seat()] };
    const scope = followupScopeFor(principal, { action: 'read', env });
    expect(followupRuleInScope(scope, { markets: ['EG'] })).toBe(true);
    expect(followupRuleInScope(scope, { markets: ['SA'] })).toBe(false);
    expect(followupRuleInScope(scope, {})).toBe(true);
  });

  it('marketplace-only structured seat cannot authorize Business follow-ups', () => {
    const principal = {
      roles: ['kiorly_ops'],
      assignments: [seat({ productScope: 'marketplace', countries: ['EG'] })],
    };
    const scope = followupScopeFor(principal, { action: 'write', env });
    expect(scope.tuples).toEqual([]);
    expect(assertFollowupAccess({ principal, action: 'write', market: 'EG', env }).ok).toBe(false);
  });
});
