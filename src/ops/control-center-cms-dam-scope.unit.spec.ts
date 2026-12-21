/**
 * R11-02 — CMS DAM resource ABAC pure helpers.
 */
import { describe, expect, it } from '@jest/globals';
import type { RoleAssignment } from '../auth/assignments-public';
import {
  assertDamResourceAccess,
  damAssetScopeWhere,
  damScopeFor,
  resolveDamMarkets,
  resolveDamProducts,
} from './control-center-cms-dam-scope';

const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };

const seat = (over: Partial<RoleAssignment> = {}): RoleAssignment => ({
  role: 'marketing',
  productScope: 'marketplace',
  countries: ['EG'],
  verticals: ['*'],
  status: 'ACTIVE',
  source: 'claim',
  ...over,
});

describe('R11-02 CMS DAM resource ABAC', () => {
  it('Egypt marketplace seat cannot authorize SA DAM assets', () => {
    const principal = { roles: ['marketing'], assignments: [seat()] };
    expect(resolveDamMarkets({ principal, env })).toEqual(['EG']);
    expect(resolveDamMarkets({ principal, requestedMarket: 'SA', env })).toEqual([]);
    expect(resolveDamProducts({ principal, env })).toEqual(expect.arrayContaining(['marketplace']));

    const denySa = assertDamResourceAccess({
      principal,
      product: 'marketplace',
      market: 'SA',
      need: 'read',
      env,
    });
    expect(denySa.ok).toBe(false);

    const okEg = assertDamResourceAccess({
      principal,
      product: 'marketplace',
      market: 'EG',
      need: 'write',
      env,
    });
    expect(okEg.ok).toBe(true);
  });

  it('does not combine Marketplace×EG with Business×SA into Marketplace×SA', () => {
    const principal = {
      roles: ['marketing', 'kiorly_marketing'],
      assignments: [
        seat({ role: 'marketing', productScope: 'marketplace', countries: ['EG'] }),
        seat({ role: 'kiorly_marketing', productScope: 'business', countries: ['SA'] }),
      ],
    };
    const scope = damScopeFor(principal, { need: 'read', env });
    expect(resolveDamMarkets({ principal, product: 'marketplace', requestedMarket: 'SA', env })).toEqual([]);
    expect(resolveDamMarkets({ principal, product: 'marketplace', env })).toEqual(['EG']);
    expect(scope.tuples.length).toBeGreaterThan(0);
  });

  it('empty covering seats yield empty list where (fail closed)', () => {
    // kiorly_ops has no CMS DAM surface roles — structured seat cannot cover DAM products.
    const principal = {
      roles: ['kiorly_ops'],
      assignments: [seat({ role: 'kiorly_ops', productScope: 'business', countries: ['EG'] })],
    };
    const scope = damScopeFor(principal, { need: 'read', env });
    expect(scope.tuples).toEqual([]);
    expect(damAssetScopeWhere(scope)).toEqual({ id: '__none__' });
  });
});
