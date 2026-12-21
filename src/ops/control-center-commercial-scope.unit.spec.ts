/**
 * R10-04 — Commercial Management resource ABAC pure helpers.
 */
import { describe, expect, it } from '@jest/globals';
import type { RoleAssignment } from '../auth/assignments-public';
import {
  COM_HISTORY_PRODUCTS,
  assertComResourceAccess,
  comActionRoles,
  comScopeFor,
  parseComProductFilter,
  resolveComMarkets,
} from './control-center-commercial-scope';

const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };

const seat = (over: Partial<RoleAssignment> = {}): RoleAssignment => ({
  role: 'ops_admin',
  productScope: 'business',
  countries: ['EG'],
  verticals: ['*'],
  status: 'ACTIVE',
  source: 'claim',
  ...over,
});

describe('R10-04 Commercial resource ABAC', () => {
  it('history products include Radiology + Nursing alongside Clinic family', () => {
    expect(COM_HISTORY_PRODUCTS).toEqual([
      'CLINIC', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY', 'NURSE',
    ]);
  });

  it('invalid product filter rejects (never unrestricted)', () => {
    expect(parseComProductFilter('WIDGET')).toEqual({
      ok: false,
      code: 'INVALID_PRODUCT',
      message: expect.stringContaining('RADIOLOGY'),
    });
    expect(parseComProductFilter('RADIOLOGY')).toEqual({ ok: true, product: 'RADIOLOGY' });
    expect(parseComProductFilter(undefined)).toEqual({ ok: true, product: undefined });
    expect(parseComProductFilter('')).toEqual({ ok: true, product: undefined });
  });

  it('default market EG does not authorize an SA-only commercial seat', () => {
    const principal = {
      roles: ['ops_admin'],
      assignments: [seat({ countries: ['SA'] })],
    };
    expect(resolveComMarkets({ principal, env })).toEqual(['SA']);
    expect(resolveComMarkets({ principal, requestedMarket: 'EG', env })).toEqual([]);

    const denyEg = assertComResourceAccess({
      principal,
      action: 'read',
      market: 'EG', // caller default — must still be authorized
      product: 'DENTAL',
      env,
    });
    expect(denyEg.ok).toBe(false);
    if (denyEg.ok) throw new Error('expected EG deny');
    expect(denyEg.reason).toMatch(/FORBIDDEN_SCOPE|NO_MATCHING|COUNTRY/);

    const okSa = assertComResourceAccess({
      principal,
      action: 'read',
      market: 'SA',
      product: 'DENTAL',
      env,
    });
    expect(okSa.ok).toBe(true);
  });

  it('marketplace seat cannot propose Business commercial changes', () => {
    const principal = {
      roles: ['marketplace_super_admin'],
      assignments: [seat({ role: 'marketplace_super_admin', productScope: 'marketplace', countries: ['EG'] })],
    };
    const deny = assertComResourceAccess({ principal, action: 'propose', market: 'EG', env });
    expect(deny.ok).toBe(false);
    if (deny.ok) throw new Error('expected propose deny');
    expect(['FORBIDDEN_WORKSPACE', 'FORBIDDEN_ROLE', 'FORBIDDEN_SCOPE']).toContain(deny.reason);
  });

  it('does not combine Business×EG with Marketplace×SA into Business×SA', () => {
    const principal = {
      roles: ['ops_admin', 'marketing'],
      assignments: [
        seat({ role: 'ops_admin', productScope: 'business', countries: ['EG'] }),
        seat({ role: 'marketing', productScope: 'marketplace', countries: ['SA'] }),
      ],
    };
    const scope = comScopeFor(principal, { action: 'read', env });
    expect(scope.markets).toEqual(['EG']);
    expect(resolveComMarkets({ principal, requestedMarket: 'SA', env })).toEqual([]);
  });

  it('R11-02: a commercial role on one seat cannot authorize another seat market', () => {
    const principal = {
      roles: ['kiorly_marketing', 'kiorly_finance'],
      assignments: [
        seat({ role: 'kiorly_marketing', productScope: 'business', countries: ['SA'] }),
        seat({ role: 'kiorly_finance', productScope: 'business', countries: ['EG'] }),
      ],
    };
    expect(comActionRoles(principal, 'propose')).toEqual(['kiorly_marketing']);
    const borrowed = assertComResourceAccess({
      principal,
      action: 'propose',
      market: 'EG',
      product: 'CLINIC',
      env,
    });
    expect(borrowed.ok).toBe(false);
    expect(assertComResourceAccess({
      principal,
      action: 'propose',
      market: 'SA',
      product: 'CLINIC',
      env,
    }).ok).toBe(true);
    expect(assertComResourceAccess({
      principal,
      action: 'read',
      market: 'EG',
      product: 'CLINIC',
      env,
    }).ok).toBe(true);
  });

  it('flat-role comCapabilities alone is insufficient when structured seats are empty/non-covering', () => {
    const principal = {
      roles: ['ops_admin'],
      assignments: [seat({ productScope: 'marketplace', countries: ['EG'] })],
    };
    const scope = comScopeFor(principal, { action: 'read', env });
    expect(scope.tuples).toEqual([]);
    expect(scope.markets).toEqual([]);
    const deny = assertComResourceAccess({ principal, action: 'read', env });
    expect(deny.ok).toBe(false);
  });
});
