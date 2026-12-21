import { ControlCenterCostLinesService } from './control-center-cost-lines.service';
import { ControlCenterUnitEconomicsController, UNIT_ECONOMICS_READ_ROLES, UNIT_ECONOMICS_WRITE_ROLES } from './control-center-unit-economics.controller';
import { REVENUE_FEED_NOT_CONNECTED, jsonSafe, parsePeriod, toCostLineInput, withoutRevenueFeed } from './control-center-unit-economics-wire';
import { financeDecision, financeScopeForApiRoute } from '../auth/finance-scopes';
import { classifyAdminRoute } from '../auth/admin-route-classification';
import { domainForAdminRoute } from './admin-operation-inventory';
import { ROLES_KEY } from '../common/auth';

const ROUTES = [
  ['GET', 'admin/internal/control-center/unit-economics/contribution'],
  ['GET', 'admin/internal/control-center/unit-economics/cost-lines'],
  ['POST', 'admin/internal/control-center/unit-economics/cost-lines'],
  ['PATCH', 'admin/internal/control-center/unit-economics/cost-lines/:id'],
  ['POST', 'admin/internal/control-center/unit-economics/cost-lines/:id/decision'],
] as const;

describe('unit economics wire (M-9): flag OFF, finance scope, classification', () => {
  const prev = process.env.CONTROL_CENTER_UNIT_ECONOMICS_ENABLED;
  afterEach(() => { if (prev === undefined) delete process.env.CONTROL_CENTER_UNIT_ECONOMICS_ENABLED; else process.env.CONTROL_CENTER_UNIT_ECONOMICS_ENABLED = prev; });

  it('every route sits under the GLOBAL_FINANCIAL_GOVERNANCE prefix, is classified GLOBAL and maps to the finance domain', () => {
    for (const [, r] of ROUTES) {
      expect(financeScopeForApiRoute(r)).toBe('GLOBAL_FINANCIAL_GOVERNANCE');
      expect(classifyAdminRoute(r)?.class).toBe('GLOBAL');
      expect(domainForAdminRoute(r)).toBe('finance');
    }
  });

  it('finance scope guard: reads need governance read, every write needs governance write', () => {
    const read = (roles: string[]) => financeDecision(roles, `GET ${ROUTES[0][1]}`).ok;
    const write = (roles: string[]) => financeDecision(roles, `POST ${ROUTES[2][1]}`).ok;
    expect(read(['finance'])).toBe(true); expect(write(['finance'])).toBe(true);
    expect(read(['business_super_admin'])).toBe(true); expect(write(['business_super_admin'])).toBe(false);
    expect(read(['kiorly_finance'])).toBe(true); expect(write(['kiorly_finance'])).toBe(false);
    expect(read(['support'])).toBe(false); expect(write(['support'])).toBe(false);
    expect(read(['sales'])).toBe(true); // scope alone is necessary, not sufficient: the route @Roles below still excludes sales
  });

  it('@Roles: write roles are a subset of read roles; sales, marketing and support are excluded; writers all hold governance write', () => {
    const roles = (name: keyof ControlCenterUnitEconomicsController): string[] => Reflect.getMetadata(ROLES_KEY, ControlCenterUnitEconomicsController.prototype[name]);
    for (const w of UNIT_ECONOMICS_WRITE_ROLES) expect(UNIT_ECONOMICS_READ_ROLES).toContain(w);
    for (const bad of ['sales', 'marketing', 'support', 'growth_admin', 'kiorly_support']) {
      expect(roles('contribution')).not.toContain(bad); expect(roles('submit')).not.toContain(bad);
    }
    for (const w of roles('decide')) expect(financeDecision([w], `POST ${ROUTES[4][1]}`).ok).toBe(true);
    expect(roles('contribution')).toEqual([...UNIT_ECONOMICS_READ_ROLES]);
    expect(roles('amend')).toEqual([...UNIT_ECONOMICS_WRITE_ROLES]);
  });

  it('flag OFF: the service answers 404 for every action before touching the database', async () => {
    delete process.env.CONTROL_CENTER_UNIT_ECONOMICS_ENABLED;
    const prisma = new Proxy({}, { get: () => { throw new Error('database touched while flag OFF'); } });
    const svc = new ControlCenterCostLinesService(prisma as never);
    const actor = { sub: 'u1', roles: ['finance'] };
    for (const call of [() => svc.list(actor, '2026-12'), () => svc.contribution(actor, '2026-12', []), () => svc.decide(actor, 'x', 'APPROVE')]) {
      await expect(call()).rejects.toMatchObject({ status: 404 });
    }
  });

  it('flag ON but caller lacks governance scope: 403 FORBIDDEN_FINANCE_SCOPE', async () => {
    process.env.CONTROL_CENTER_UNIT_ECONOMICS_ENABLED = 'true';
    const svc = new ControlCenterCostLinesService({} as never);
    await expect(svc.list({ sub: 'u1', roles: ['support'] }, '2026-12')).rejects.toMatchObject({ status: 403 });
    await expect(svc.decide({ sub: 'u1', roles: ['business_super_admin'] }, 'x', 'APPROVE')).rejects.toMatchObject({ status: 403 });
  });
});

describe('unit economics wire helpers', () => {
  it('parsePeriod accepts YYYY-MM only', () => {
    expect(parsePeriod('2026-12')).toBe('2026-12');
    for (const bad of [undefined, '', '2026-13', '2026-1', '202612', 5]) expect(() => parsePeriod(bad)).toThrow();
  });

  it('toCostLineInput converts a digit string to bigint and refuses numbers and decimals', () => {
    expect(toCostLineInput({ category: 'x', amountMinor: '12345' }).amountMinor).toBe(12345n);
    expect(toCostLineInput({ category: 'x', amountMinor: null }).amountMinor).toBeNull();
    for (const bad of [12.5, 100, '1.5', '-5', '9'.repeat(30), {}]) expect(() => toCostLineInput({ amountMinor: bad })).toThrow();
  });

  it('jsonSafe turns bigint and dates into strings, recursively', () => {
    expect(jsonSafe({ a: 1n, b: [2n, { c: new Date('2026-12-16T00:00:00Z') }], d: null })).toEqual({ a: '1', b: ['2', { c: '2026-12-16T00:00:00.000Z' }], d: null });
  });

  it('withoutRevenueFeed never leaves a zero or a negative margin: revenue-dependent figures are UNAVAILABLE, cost stays', () => {
    const out = withoutRevenueFeed({
      period: '2026-12', label: 'CONTRIBUTION_MARGIN_NOT_NET_PROFIT', combined: null, excluded: [],
      perCurrency: { EGP: { currency: 'EGP', revenueMinor: '0', costMinor: '500000', incompleteReasons: [], complete: true, contribution: { status: 'OK', value: '-500000' }, contributionMarginPct: { status: 'UNAVAILABLE' } } },
    }) as { revenueFeed: string; perCurrency: Record<string, Record<string, unknown>> };
    expect(out.revenueFeed).toBe('NOT_CONNECTED');
    const c = out.perCurrency.EGP;
    expect(c.costMinor).toBe('500000');
    expect(c.revenueMinor).toBeNull();
    expect(c.complete).toBe(false);
    expect(c.incompleteReasons).toContain(REVENUE_FEED_NOT_CONNECTED);
    expect(c.contribution).toMatchObject({ status: 'UNAVAILABLE', reason: REVENUE_FEED_NOT_CONNECTED });
    expect(c.contributionMarginPct).toMatchObject({ status: 'UNAVAILABLE', reason: REVENUE_FEED_NOT_CONNECTED });
  });
});
