import { buildContributionView, serializeContributionView, type RevenueLine } from './control-center-contribution';
import { validateCostLine, type CountableLine } from './control-center-cost-lines';
import type { Kpi } from './control-center-unit-economics';

const P = '2026-11';
let n = 0;
function cost(over: Record<string, unknown>): CountableLine {
  const v = validateCostLine({ category: 'CLOUD_HOSTING', amountMinor: 1n, currency: 'EGP', period: P, sourceClass: 'ACTUAL_ACCRUED', owner: 'o', ...over } as never);
  if (!v.ok) throw new Error(v.errors.join());
  n++;
  return { ...v.value, id: `c${n}`, status: 'APPROVED', approvedAt: `2026-12-01T00:00:${String(n).padStart(2, '0')}Z` };
}
const rev = (stream: RevenueLine['stream'], amountMinor: bigint, over: Partial<RevenueLine> = {}): RevenueLine => ({ stream, amountMinor, currency: 'EGP', period: P, ...over });
const v = (k: Kpi): string => (k.status === 'OK' ? k.value : `${k.status}:${k.reason}`);

describe('contribution view', () => {
  const revenue: RevenueLine[] = [
    rev('SAAS_RECOGNIZED', 1_000_000n, { sourceRef: 'bill-1' }),
    rev('SAAS_CONTRACTED', 900_000n, { sourceRef: 'bill-1c' }), // alternate definition of the same money
    rev('MARKETPLACE_COMMISSION_NET', 300_000n, { sourceRef: 'com-1' }),
    rev('MARKETPLACE_COMMISSION_NET', 300_000n, { sourceRef: 'com-1' }), // same row twice
    rev('LEDGER_FEE_NET', 300_000n, { sourceRef: 'led-1' }), // overlaps commission
    rev('GMV', 50_000_000n, { sourceRef: 'gmv-1' }),
    rev('TRIAL', 70_000n, { sourceRef: 'trial-1' }),
    rev('SAAS_RECOGNIZED', 5n, { period: '2026-10', sourceRef: 'old' }),
  ];
  const costs = [
    cost({ sourceClass: 'ACTUAL_INVOICED', amountMinor: 200_000n, sourceRef: 'INV-1' }),
    cost({ sourceClass: 'ACTUAL_INVOICED', amountMinor: 200_000n, sourceRef: 'INV-1' }), // double entry of the same invoice
    cost({ category: 'PSP_FEES', amountMinor: 50_000n }),
    cost({ category: 'SUPPORT_TOOLING', sourceClass: 'ESTIMATED', amountMinor: 25_000n }),
    cost({ category: 'ACQUISITION_PAID', amountMinor: 400_000n }),
    cost({ sourceClass: 'FORECAST', amountMinor: 999_999n }),
  ];
  const view = buildContributionView({ period: P, revenue, costLines: costs });
  const egp = view.perCurrency.EGP;

  it('revenue = recognized 1,000,000 + commission 300,000 = 1,300,000 (GMV, trial, alternates, overlaps, duplicates and other periods excluded)', () => {
    expect(egp.revenueMinor).toBe(1_300_000n);
    const reasons = Object.fromEntries(view.excluded.map((e) => [e.ref, e.reason]));
    expect(reasons['gmv-1']).toBe('NOT_REVENUE_GMV');
    expect(reasons['trial-1']).toBe('NOT_PAID_TRIAL');
    expect(reasons['bill-1c']).toBe('ALTERNATE_SAAS_DEFINITION');
    expect(reasons['led-1']).toBe('POSSIBLE_LEDGER_COMMISSION_OVERLAP');
    expect(reasons['com-1']).toBe('DUPLICATE_SOURCE_REF');
    expect(reasons['old']).toBe('PERIOD_MISMATCH');
  });
  it('cost = 200,000 + 50,000 + 25,000 = 275,000; contribution 1,025,000 = 78.85 percent; labelled estimated and not net profit', () => {
    expect(egp.costMinor).toBe(275_000n);
    expect(egp.acquisitionMinor).toBe(400_000n);
    expect(v(egp.contribution)).toBe('1025000');
    expect(v(egp.contributionMarginPct)).toBe('78.85');
    expect(egp.basis).toBe('ESTIMATED');
    expect(view.label).toBe('CONTRIBUTION_MARGIN_NOT_NET_PROFIT');
    const reasons = view.excluded.map((e) => e.reason);
    expect(reasons).toEqual(expect.arrayContaining(['DUPLICATE_COST_REF', 'FORECAST_NOT_ACTUAL', 'ACQUISITION_SEPARATE']));
  });
  it('is JSON safe', () => {
    expect(() => JSON.stringify(serializeContributionView(view))).not.toThrow();
  });
});

describe('missing or partial cost data', () => {
  it('no approved cost line: contribution is UNAVAILABLE, not equal to revenue', () => {
    const w = buildContributionView({ period: P, revenue: [rev('SAAS_CONTRACTED', 100_000n, { sourceRef: 'a' })], costLines: [] });
    expect(v(w.perCurrency.EGP.contribution)).toBe('UNAVAILABLE:MISSING_INPUT');
    expect(w.perCurrency.EGP.complete).toBe(false);
    expect(w.perCurrency.EGP.incompleteReasons).toContain('NO_APPROVED_COST_LINES');
  });
  it('an UNAVAILABLE cost line marks the view incomplete but never counts as zero cost silently', () => {
    const w = buildContributionView({ period: P, revenue: [rev('SAAS_CONTRACTED', 100_000n, { sourceRef: 'a' })], costLines: [cost({ amountMinor: 10_000n }), cost({ category: 'PSP_FEES', sourceClass: 'UNAVAILABLE', amountMinor: null })] });
    expect(w.perCurrency.EGP.complete).toBe(false);
    expect(w.perCurrency.EGP.incompleteReasons).toContain('COST_UNAVAILABLE:PSP_FEES');
    expect(w.perCurrency.EGP.costMinor).toBe(10_000n);
  });
  it('zero revenue: contribution is computed, margin percent is UNAVAILABLE', () => {
    const w = buildContributionView({ period: P, revenue: [], costLines: [cost({ amountMinor: 10_000n })] });
    expect(v(w.perCurrency.EGP.contribution)).toBe('-10000');
    expect(v(w.perCurrency.EGP.contributionMarginPct)).toBe('UNAVAILABLE:ZERO_DENOMINATOR');
  });
  it('actual-only costs and contracted_authoritative revenue give an ACTUAL basis; an estimated revenue kind downgrades it', () => {
    const c = [cost({ amountMinor: 10n, sourceClass: 'ACTUAL_ACCRUED' })];
    expect(buildContributionView({ period: P, revenue: [rev('SAAS_CONTRACTED', 100n, { revenueKind: 'contracted_authoritative' })], costLines: c }).perCurrency.EGP.basis).toBe('ACTUAL');
    expect(buildContributionView({ period: P, revenue: [rev('SAAS_CONTRACTED', 100n, { revenueKind: 'contracted_estimated' })], costLines: c }).perCurrency.EGP.basis).toBe('ESTIMATED');
  });
  it('superseded cost lines are not double counted', () => {
    const a = cost({ amountMinor: 100n, sourceRef: 'X1', sourceClass: 'ACTUAL_INVOICED' });
    const b = { ...cost({ amountMinor: 120n, sourceRef: 'X1', sourceClass: 'ACTUAL_INVOICED' }), supersedesId: a.id };
    const w = buildContributionView({ period: P, revenue: [rev('SAAS_CONTRACTED', 1_000n)], costLines: [a, b] });
    expect(w.perCurrency.EGP.costMinor).toBe(120n);
    expect(w.excluded).toContainEqual({ ref: a.id, reason: 'SUPERSEDED' });
  });
});

describe('currencies never combined', () => {
  it('EGP and USD are reported separately; the combined answer is UNAVAILABLE', () => {
    const w = buildContributionView({
      period: P,
      revenue: [rev('SAAS_CONTRACTED', 1_000n, { sourceRef: 'e' }), rev('SAAS_CONTRACTED', 400n, { currency: 'USD', sourceRef: 'u' })],
      costLines: [cost({ amountMinor: 100n }), cost({ amountMinor: 50n, currency: 'USD' })],
    });
    expect(v(w.perCurrency.EGP.contribution)).toBe('900');
    expect(v(w.perCurrency.USD.contribution)).toBe('350');
    expect(w.combined).toEqual({ status: 'UNAVAILABLE', reason: 'NO_APPROVED_CONVERSION_POLICY' });
  });
});

describe('hygiene', () => {
  it('new files contain no legacy brand word', () => {
    const fs = require('node:fs') as typeof import('node:fs'); // eslint-disable-line
    const word = ['kio', 'rex'].join('');
    const dir = __dirname;
    const files = fs.readdirSync(dir).filter((f) => /^control-center-(unit-economics|cost-|contribution)/.test(f));
    expect(files.length).toBeGreaterThanOrEqual(9);
    for (const f of files) expect(fs.readFileSync(`${dir}/${f}`, 'utf8').toLowerCase()).not.toContain(word);
  });
});
