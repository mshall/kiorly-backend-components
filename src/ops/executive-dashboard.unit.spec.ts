import { describe, expect, it } from '@jest/globals';
import {
  assertNoMoneyDoubleCount, authorizedProducts, bookingRates, cairoMidnight, cairoYmd, commissionNetFromFacts,
  metricOk, metricUnavailable, parseExecutiveQuery, periodWindow, resolveMarketFilter, resolveProductFilter, slicesFor,
} from './executive-dashboard';

describe('executive-dashboard pure rules', () => {
  it('bookingRates: percentages null when total is 0 (never invent 0%)', () => {
    const z = bookingRates({ total: 0, completed: 0, cancelled: 0, noShow: 0 });
    expect(z.completedRatePct).toBeNull();
    expect(z.cancelRatePct).toBeNull();
    expect(z.noShowRatePct).toBeNull();
  });

  it('bookingRates: completed / cancel / no-show rates from counts', () => {
    const r = bookingRates({ total: 200, completed: 150, cancelled: 40, noShow: 10 });
    expect(r.completedRatePct).toBe(75);
    expect(r.cancelRatePct).toBe(20);
    expect(r.noShowRatePct).toBe(5);
  });

  it('commissionNetFromFacts: CONFIRMED/BILLED minus reversals; PENDING excluded', () => {
    const net = commissionNetFromFacts([
      { kind: 'CHARGE', status: 'CONFIRMED', amountMinor: 10_000 },
      { kind: 'CHARGE', status: 'BILLED', amountMinor: 5_000 },
      { kind: 'CHARGE', status: 'PENDING', amountMinor: 99_000 },
      { kind: 'REVERSAL', status: 'REVERSED', amountMinor: 2_000 },
    ]);
    expect(net.revenueMinor).toBe(13_000);
    expect(net.pendingMinor).toBe(99_000);
  });

  it('periodWindow: 7d / 30d / 90d look back from now', () => {
    const now = new Date('2026-12-13T12:00:00.000Z');
    expect(periodWindow('7d', now).from.toISOString()).toBe(new Date(now.getTime() - 7 * 86_400_000).toISOString());
    expect(periodWindow('30d', now).from.toISOString()).toBe(new Date(now.getTime() - 30 * 86_400_000).toISOString());
    expect(periodWindow('90d', now).timeZone).toBe('Africa/Cairo');
  });

  it('periodWindow mtd starts at Cairo midnight of month-1', () => {
    const now = new Date('2026-12-13T12:00:00.000Z');
    const { y, m } = cairoYmd(now);
    const from = periodWindow('mtd', now).from;
    expect(cairoYmd(from)).toEqual({ y, m, d: 1 });
    expect(from.getTime()).toBe(cairoMidnight(y, m, 1).getTime());
  });

  it('product filter: marketplace_super_admin cannot open business-only', () => {
    expect(resolveProductFilter('marketplace', ['marketplace_super_admin'])).toEqual({ ok: true, value: 'marketplace' });
    expect(resolveProductFilter('business', ['marketplace_super_admin'])).toMatchObject({ ok: false, code: 'FORBIDDEN_WORKSPACE' });
  });

  it('product filter: business_super_admin cannot open marketplace-only', () => {
    expect(resolveProductFilter('business', ['business_super_admin'])).toEqual({ ok: true, value: 'business' });
    expect(resolveProductFilter('marketplace', ['business_super_admin'])).toMatchObject({ ok: false, code: 'FORBIDDEN_WORKSPACE' });
  });

  it('product filter: platform_owner may request all; marketplace-only seat narrows all → marketplace', () => {
    expect(resolveProductFilter('all', ['platform_owner'])).toEqual({ ok: true, value: 'all' });
    expect(resolveProductFilter('all', ['marketplace_super_admin'])).toEqual({ ok: true, value: 'marketplace' });
    expect(resolveProductFilter('all', ['business_super_admin'])).toEqual({ ok: true, value: 'business' });
  });

  it('authorizedProducts lists only reachable product scopes', () => {
    expect(authorizedProducts(['marketplace_super_admin'])).toEqual(['marketplace']);
    expect(authorizedProducts(['business_super_admin'])).toEqual(['business']);
    expect(authorizedProducts(['platform_owner'])).toEqual(['marketplace', 'business', 'all']);
  });

  it('market filter refuses countries outside authorized list', () => {
    expect(resolveMarketFilter('EG', ['ops_admin'])).toEqual({ ok: true, value: 'EG' });
    expect(resolveMarketFilter('SA', ['ops_admin'])).toMatchObject({ ok: false, code: 'FORBIDDEN_COUNTRY' });
  });

  it('parseExecutiveQuery rejects unknown period / product', () => {
    expect(parseExecutiveQuery({ period: '1y' }, ['platform_owner'])).toMatchObject({ ok: false, code: 'FILTER_INVALID' });
    expect(parseExecutiveQuery({ product: 'dental' }, ['platform_owner'])).toMatchObject({ ok: false, code: 'FILTER_INVALID' });
  });

  it('slicesFor never merges money domains', () => {
    expect(slicesFor('marketplace')).toEqual(['marketplace']);
    expect(slicesFor('business')).toEqual(['business']);
    expect(slicesFor('all')).toEqual(['marketplace', 'business']);
  });

  it('assertNoMoneyDoubleCount rejects blended marketplace+business money totals', () => {
    const ok = assertNoMoneyDoubleCount([
      metricOk('marketplace.gmvMinor', 'marketplace', 100, { unit: 'minor', currency: 'EGP', isRevenue: false }),
      metricOk('business.commissionClaimsMinor', 'business', 50, { unit: 'minor', currency: 'EGP' }),
    ]);
    expect(ok.ok).toBe(true);

    const bad = assertNoMoneyDoubleCount([
      metricOk('marketplace.gmvMinor', 'marketplace', 100, { unit: 'minor', currency: 'EGP', isRevenue: false }),
      metricOk('business.commissionClaimsMinor', 'business', 50, { unit: 'minor', currency: 'EGP' }),
      metricOk('combinedCommerceMinor', 'shared', 150, { unit: 'minor', currency: 'EGP' }),
    ]);
    expect(bad.ok).toBe(false);
    expect(bad.offenders).toContain('combinedCommerceMinor');
  });

  it('unavailable metrics keep null value (never coerce to 0)', () => {
    const m = metricUnavailable('subscription.mrrMinor', 'business', 'BILLING_PROJECTION_DISABLED', { unit: 'minor', currency: 'EGP', revenueKind: 'unavailable' });
    expect(m.value).toBeNull();
    expect(m.state).toBe('unavailable');
    expect(m.provenance).toBe('unavailable');
    expect(m.revenueKind).toBe('unavailable');
  });

  it('assignment markets override flat role markets when provided', () => {
    const env = { CONTROL_CENTER_MARKETS: 'EG,SA' };
    const seat = (countries: string[]) => ({
      role: 'ops_admin',
      productScope: 'marketplace' as const,
      countries,
      verticals: ['*'] as const,
      status: 'ACTIVE' as const,
    });
    // Flat ops_admin stays EG-only even when the deployment advertises SA.
    expect(resolveMarketFilter('SA', ['ops_admin'], env)).toMatchObject({ ok: false, code: 'FORBIDDEN_COUNTRY' });
    expect(resolveMarketFilter('SA', ['ops_admin'], env, [seat(['SA', 'EG'])])).toEqual({ ok: true, value: 'SA' });
    expect(resolveMarketFilter('SA', ['ops_admin'], env, [seat(['EG'])])).toMatchObject({ ok: false, code: 'FORBIDDEN_COUNTRY' });
  });
});
