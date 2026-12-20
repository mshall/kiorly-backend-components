import { describe, expect, it } from '@jest/globals';
import type { AuthRoleAssignment } from '../common/auth';
import {
  BUSINESS_CALENDAR_ENABLE_ENV,
  businessCalendarDenial,
  businessCalendarEnabled,
  calendarScopeFor,
  calendarWindow,
  eventCoveredByTuples,
  eventInWindow,
  eventVisible,
  okSource,
  parseCalendarQuery,
  migrationMilestoneEvent,
  recountVisibleSources,
  resolveCalendarFilters,
  unavailableSource,
  zonedLocalToUtc,
} from './control-center-business-calendar';

const egBusiness: AuthRoleAssignment = {
  role: 'kiorly_sales',
  productScope: 'business',
  countries: ['EG'],
  verticals: ['*'],
  organizations: ['*'],
  tenants: ['*'],
  source: 'claim',
};

const saMarketplace: AuthRoleAssignment = {
  role: 'marketing',
  productScope: 'marketplace',
  countries: ['SA'],
  verticals: ['*'],
  organizations: ['*'],
  tenants: ['*'],
  source: 'claim',
};

describe('R11-21 business calendar flag', () => {
  it('defaults OFF and only true/1/on enable', () => {
    expect(businessCalendarEnabled({})).toBe(false);
    expect(businessCalendarDenial({})).toMatchObject({ code: 'FEATURE_DISABLED', key: BUSINESS_CALENDAR_ENABLE_ENV });
    expect(businessCalendarEnabled({ [BUSINESS_CALENDAR_ENABLE_ENV]: 'true' })).toBe(true);
  });
});

describe('R11-21 filter scope (assignment-preserving)', () => {
  const env = { CONTROL_CENTER_MARKETS: 'EG,SA' };

  it('omitted market stays inside the seat allow-list (does not expand to SA)', () => {
    const principal = { roles: ['kiorly_sales'], assignments: [egBusiness] };
    const scope = calendarScopeFor(principal, { env });
    expect(scope.markets).toEqual(['EG']);
    const resolved = resolveCalendarFilters({ principal, env });
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.markets).toEqual(['EG']);
  });

  it('invalid product is rejected and does not expand access', () => {
    const parsed = parseCalendarQuery({ product: 'clinic' });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.code).toBe('INVALID_PRODUCT');
  });

  it('invalid market format is rejected', () => {
    const parsed = parseCalendarQuery({ market: 'Egypt' });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.code).toBe('INVALID_MARKET');
  });

  it('out-of-seat market is denied, never widened', () => {
    const principal = { roles: ['kiorly_sales'], assignments: [egBusiness] };
    const resolved = resolveCalendarFilters({ principal, requestedMarket: 'SA', env });
    expect(resolved.ok).toBe(false);
    if (!resolved.ok) expect(resolved.code).toBe('FORBIDDEN_SCOPE');
  });

  it('a Business seat does not inherit global events or the Marketplace workspace', () => {
    const principal = { roles: ['kiorly_sales'], assignments: [egBusiness] };
    const scope = calendarScopeFor(principal, { env });
    expect(scope.products).toEqual(['business']);
    const global = resolveCalendarFilters({ principal, requestedProduct: 'global', env });
    expect(global.ok).toBe(false);
    expect(eventCoveredByTuples({ product: 'global', market: 'EG' }, scope.tuples)).toBe(false);
    expect(eventCoveredByTuples({ product: 'business', market: 'EG' }, scope.tuples)).toBe(true);
  });

  it('a legacy assignment cannot widen a Business seat to every workspace', () => {
    const principal = {
      roles: ['kiorly_sales'],
      assignments: [{ ...egBusiness, source: 'legacy' as const, productScope: 'business' as const }],
    };
    expect(calendarScopeFor(principal, { env }).products).toEqual(['business']);
  });

  it('empty assignments stay on the role workspace; legacy broad roles collapse when the kill switch is off', () => {
    const sales = calendarScopeFor({ roles: ['kiorly_sales'] }, { env });
    expect(sales.products).toEqual(['business']);
    const broadOn = calendarScopeFor(
      { roles: ['ops_admin'] },
      { env: { ...env, CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'true' } },
    );
    expect(broadOn.products.sort()).toEqual(['business', 'global', 'marketplace']);
    const broadOff = calendarScopeFor(
      { roles: ['ops_admin'] },
      { env: { ...env, CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'false' } },
    );
    expect(broadOff.products).toEqual(['marketplace']);
  });

  it('Cartesian seats do not combine Marketplace×SA with Business×EG', () => {
    const principal = {
      roles: ['kiorly_sales', 'marketing'],
      assignments: [egBusiness, saMarketplace],
    };
    const egBiz = resolveCalendarFilters({ principal, requestedMarket: 'EG', requestedProduct: 'business', env });
    expect(egBiz.ok).toBe(true);
    const saBiz = resolveCalendarFilters({ principal, requestedMarket: 'SA', requestedProduct: 'business', env });
    expect(saBiz.ok).toBe(false);
    const egMx = resolveCalendarFilters({ principal, requestedMarket: 'EG', requestedProduct: 'marketplace', env });
    expect(egMx.ok).toBe(false);
  });

  it('event visibility stays assignment-preserving (no Business×SA or Marketplace×EG leak)', () => {
    const principal = {
      roles: ['kiorly_sales', 'marketing'],
      assignments: [egBusiness, saMarketplace],
    };
    const resolved = resolveCalendarFilters({ principal, env });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok) return;
    expect(eventCoveredByTuples({ product: 'business', market: 'EG' }, resolved.tuples)).toBe(true);
    expect(eventCoveredByTuples({ product: 'marketplace', market: 'SA' }, resolved.tuples)).toBe(true);
    expect(eventCoveredByTuples({ product: 'business', market: 'SA' }, resolved.tuples)).toBe(false);
    expect(eventCoveredByTuples({ product: 'marketplace', market: 'EG' }, resolved.tuples)).toBe(false);
    expect(eventVisible(
      { product: 'business', market: 'SA', ownerSub: null, status: null, priority: null },
      { tuples: resolved.tuples },
    )).toBe(false);
  });
});

describe('R11-21 unavailable source', () => {
  it('UNAVAILABLE keeps eventCount null, never zero', () => {
    const row = unavailableSource('migration_milestones', 'HUB_NOT_CONFIGURED', 'Migration Hub is not configured');
    expect(row.status).toBe('UNAVAILABLE');
    expect(row.eventCount).toBeNull();
    expect(row.eventCount).not.toBe(0);
  });

  it('DISABLED source is not an empty OK', () => {
    const row = unavailableSource('sales_demos', 'CRM_DISABLED', 'CRM off', 'DISABLED');
    expect(row.status).toBe('DISABLED');
    expect(row.eventCount).toBeNull();
  });

  it('OK source may report a real zero after a successful read', () => {
    expect(okSource('support_sla', 0).eventCount).toBe(0);
    expect(okSource('support_sla', 0).status).toBe('OK');
  });

  it('source counts follow visible events and do not leak filtered rows', () => {
    const recounted = recountVisibleSources(
      [
        okSource('credential_expiry', 4),
        unavailableSource('migration_milestones', 'HUB_NOT_CONFIGURED', 'Migration Hub is not configured'),
      ],
      [{ source: 'credential_expiry' }],
    );
    expect(recounted[0]?.eventCount).toBe(1);
    expect(recounted[1]?.status).toBe('UNAVAILABLE');
    expect(recounted[1]?.eventCount).toBeNull();
  });

  it('a Migration Hub milestone without a market is dropped, and an EG stage stays inside an EG Business seat', () => {
    expect(migrationMilestoneEvent({
      jobId: 'mhjob_1',
      stage: 'GO_LIVE',
      updatedAt: '2026-12-18T10:00:00.000Z',
      market: '',
      orgRef: 'org-eg',
      ownerSub: null,
    })).toBeNull();
    const eg = migrationMilestoneEvent({
      jobId: 'mhjob_1',
      stage: 'GO_LIVE',
      updatedAt: '2026-12-18T10:00:00.000Z',
      market: 'eg',
      orgRef: 'org-eg',
      ownerSub: 'owner-1',
    });
    expect(eg?.market).toBe('EG');
    expect(eg?.product).toBe('business');
    expect(eg?.href).toBe('/control-center/providers/org-eg');
    const principal = { roles: ['kiorly_sales'], assignments: [egBusiness] };
    const resolved = resolveCalendarFilters({ principal, env: { CONTROL_CENTER_MARKETS: 'EG,SA' } });
    expect(resolved.ok).toBe(true);
    if (!resolved.ok || !eg) return;
    expect(eventCoveredByTuples(eg, resolved.tuples)).toBe(true);
    const sa = migrationMilestoneEvent({
      jobId: 'mhjob_2',
      stage: 'FAILED',
      updatedAt: '2026-12-18T10:00:00.000Z',
      market: 'SA',
      orgRef: 'org-sa',
      ownerSub: null,
    });
    expect(sa).not.toBeNull();
    if (sa) expect(eventCoveredByTuples(sa, resolved.tuples)).toBe(false);
  });
});

describe('R11-21 timezone window', () => {
  it('Africa/Cairo day window is local midnight to next midnight, not UTC', () => {
    const anchor = zonedLocalToUtc({ year: 2026, month: 12, day: 18, hour: 12 }, 'Africa/Cairo');
    const { from, to } = calendarWindow({ view: 'day', timezone: 'Africa/Cairo', anchor });
    expect(from.toISOString()).toBe('2026-12-17T22:00:00.000Z'); // Cairo is UTC+2 in December
    expect(to.toISOString()).toBe('2026-12-18T22:00:00.000Z');
    expect(eventInWindow(new Date('2026-12-17T21:59:59.000Z'), from, to)).toBe(false);
    expect(eventInWindow(new Date('2026-12-17T22:00:00.000Z'), from, to)).toBe(true);
    expect(eventInWindow(new Date('2026-12-18T21:59:59.000Z'), from, to)).toBe(true);
    expect(eventInWindow(new Date('2026-12-18T22:00:00.000Z'), from, to)).toBe(false);
  });

  it('week window starts Monday in the requested zone', () => {
    const anchor = zonedLocalToUtc({ year: 2026, month: 12, day: 18, hour: 12 }, 'Africa/Cairo'); // Friday
    const { from, to } = calendarWindow({ view: 'week', timezone: 'Africa/Cairo', anchor });
    expect(from.toISOString()).toBe('2026-12-13T22:00:00.000Z'); // Monday 14 Dec 00:00 Cairo
    expect(to.toISOString()).toBe('2026-12-20T22:00:00.000Z');
  });

  it('rejects unknown timezone', () => {
    const parsed = parseCalendarQuery({ timezone: 'Not/AZone' });
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error.code).toBe('INVALID_TIMEZONE');
  });
});
