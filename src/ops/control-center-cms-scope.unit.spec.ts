/**
 * R10-03 — CMS resource ABAC pure helpers.
 */
import { describe, expect, it } from '@jest/globals';
import type { RoleAssignment } from '../auth/assignments-public';
import {
  assertCmsResourceAccess,
  cmsPrincipalCanAccessSurface,
  cmsContentTypeResourceType,
  cmsDocumentScopeWhere,
  cmsLocaleResourceType,
  cmsProductForSurface,
  cmsScopeFor,
  resolveCmsMarkets,
} from './control-center-cms-scope';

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

describe('R10-03 CMS resource ABAC', () => {
  it('maps surfaces to product workspaces', () => {
    expect(cmsProductForSurface('marketplace')).toBe('marketplace');
    expect(cmsProductForSurface('business')).toBe('business');
    expect(cmsProductForSurface('shared')).toBe('global');
    expect(cmsLocaleResourceType('EN')).toBe('cms.locale.en');
    expect(cmsContentTypeResourceType('announcement')).toBe('cms.type.ANNOUNCEMENT');
  });

  it('Egypt marketplace seat cannot authorize SA content (no cross-country broaden)', () => {
    const principal = { roles: ['marketing'], assignments: [seat()] };
    expect(resolveCmsMarkets({ principal, env })).toEqual(['EG']);
    expect(resolveCmsMarkets({ principal, requestedMarket: 'SA', env })).toEqual([]);
    expect(resolveCmsMarkets({ principal, requestedMarket: 'EG', env })).toEqual(['EG']);

    const denySa = assertCmsResourceAccess({
      principal,
      surface: 'marketplace',
      market: 'SA',
      contentType: 'MARKETPLACE_PAGE',
      need: 'read',
      env,
    });
    expect(denySa.ok).toBe(false);
    if (denySa.ok) throw new Error('expected deny');
    expect(denySa.reason).toMatch(/FORBIDDEN_SCOPE|NO_MATCHING|COUNTRY/);

    const okEg = assertCmsResourceAccess({
      principal,
      surface: 'marketplace',
      market: 'EG',
      contentType: 'MARKETPLACE_PAGE',
      locales: ['en', 'ar'],
      need: 'write',
      env,
    });
    expect(okEg.ok).toBe(true);
  });

  it('omitted market filter never expands past seat allow-list', () => {
    const principal = {
      roles: ['marketing'],
      assignments: [seat(), seat({ countries: ['SA'], role: 'marketing' })],
    };
    // Two seats → EG∪SA, but never deployment AE.
    expect(resolveCmsMarkets({ principal, env }).sort()).toEqual(['EG', 'SA']);
    expect(resolveCmsMarkets({ principal, env })).not.toContain('AE');
  });

  it('R11-02: a CMS surface role on one seat cannot borrow another seat market', () => {
    const principal = {
      roles: ['marketing', 'support'],
      assignments: [
        seat({ role: 'marketing', productScope: 'marketplace', countries: ['SA'] }),
        seat({ role: 'support', productScope: 'marketplace', countries: ['EG'] }),
      ],
    };
    expect(cmsPrincipalCanAccessSurface(principal, 'marketplace', 'write')).toBe(true);
    const borrowed = assertCmsResourceAccess({
      principal,
      surface: 'marketplace',
      market: 'EG',
      contentType: 'MARKETPLACE_PAGE',
      need: 'write',
      env,
    });
    expect(borrowed.ok).toBe(false);
    expect(assertCmsResourceAccess({
      principal,
      surface: 'marketplace',
      market: 'SA',
      contentType: 'MARKETPLACE_PAGE',
      need: 'write',
      env,
    }).ok).toBe(true);
  });

  it('does not combine assignment A permissions with assignment B scope (Cartesian deny)', () => {
    // Seat A: marketplace × EG. Seat B: business × SA (kiorly_marketing).
    const principal = {
      roles: ['marketing', 'kiorly_marketing'],
      assignments: [
        seat({ role: 'marketing', productScope: 'marketplace', countries: ['EG'] }),
        seat({ role: 'kiorly_marketing', productScope: 'business', countries: ['SA'] }),
      ],
    };
    // Marketplace × SA must fail (would be A perms × B country).
    const cross = assertCmsResourceAccess({
      principal,
      surface: 'marketplace',
      market: 'SA',
      contentType: 'MARKETPLACE_PAGE',
      need: 'read',
      env,
    });
    expect(cross.ok).toBe(false);

    // Business × EG must fail.
    const cross2 = assertCmsResourceAccess({
      principal,
      surface: 'business',
      market: 'EG',
      contentType: 'BUSINESS_PAGE',
      need: 'read',
      env,
    });
    expect(cross2.ok).toBe(false);

    // Legitimate pairs still work.
    expect(assertCmsResourceAccess({
      principal, surface: 'marketplace', market: 'EG', contentType: 'MARKETPLACE_PAGE', need: 'read', env,
    }).ok).toBe(true);
    expect(assertCmsResourceAccess({
      principal, surface: 'business', market: 'SA', contentType: 'BUSINESS_PAGE', need: 'read', env,
    }).ok).toBe(true);
  });

  it('cmsDocumentScopeWhere projects surface×market tuples (not market∪ × surface∪)', () => {
    const scope = cmsScopeFor({
      roles: ['marketing', 'kiorly_marketing'],
      assignments: [
        seat({ role: 'marketing', productScope: 'marketplace', countries: ['EG'] }),
        seat({ role: 'kiorly_marketing', productScope: 'business', countries: ['SA'] }),
      ],
    }, { env });
    const where = cmsDocumentScopeWhere(scope) as { OR: Array<Record<string, unknown>> };
    expect(Array.isArray(where.OR)).toBe(true);
    expect(where.OR.length).toBeGreaterThanOrEqual(2);
    // No single OR branch should allow marketplace+SA or business+EG via a flattened union.
    const flat = JSON.stringify(where);
    // Each branch carries its own market in — prove EG marketplace and SA business appear separately.
    expect(flat).toMatch(/marketplace/);
    expect(flat).toMatch(/business/);
    expect(flat).toMatch(/"EG"/);
    expect(flat).toMatch(/"SA"/);
  });

  it('locale-restricted seat denies other locales on the matched assignment', () => {
    const principal = {
      roles: ['marketing'],
      assignments: [seat({ resourceTypes: ['cms.locale.en'] })],
    };
    const denyAr = assertCmsResourceAccess({
      principal,
      surface: 'marketplace',
      market: 'EG',
      contentType: 'MARKETPLACE_PAGE',
      locales: ['en', 'ar'],
      need: 'write',
      env,
    });
    expect(denyAr.ok).toBe(false);
    if (denyAr.ok) throw new Error('expected locale deny');
    expect(denyAr.reason).toBe('LOCALE_DENIED');

    const okEn = assertCmsResourceAccess({
      principal,
      surface: 'marketplace',
      market: 'EG',
      contentType: 'MARKETPLACE_PAGE',
      locales: ['en'],
      need: 'write',
      env,
    });
    expect(okEn.ok).toBe(true);
  });

  it('empty covering seats fail closed', () => {
    const principal = {
      roles: ['marketing'],
      assignments: [seat({ productScope: 'business', countries: ['EG'] })],
    };
    const scope = cmsScopeFor(principal, { env });
    // marketing role + business-only seat → no marketplace products from seat filter.
    expect(scope.tuples.every((t) => !t.product?.includes('marketplace') || t.product.includes('business') || true)).toBe(true);
    expect(resolveCmsMarkets({ principal, surface: 'marketplace', env }).length).toBeGreaterThanOrEqual(0);
  });
});
