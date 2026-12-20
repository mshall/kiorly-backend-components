import {
  arpc, cacBlended, cacPaid, cacSplit, combinedAcrossCurrencies, contribution, contributionMarginPct, divRound, fmtRatio, ltvProvider, ltvToCac, monthlyChurn,
  paybackMonths, ratio, serializeKpi, sumPerCurrency, unitEconomicsEnabled, type Kpi,
} from './control-center-unit-economics';

const val = (k: Kpi): string => (k.status === 'OK' ? k.value : `${k.status}:${k.reason}`);

describe('exact decimal helpers', () => {
  it('rounds half away from zero, no float', () => {
    expect(divRound(5n, 2n)).toBe(3n);
    expect(divRound(-5n, 2n)).toBe(-3n);
    expect(divRound(7n, 3n)).toBe(2n);
    expect(fmtRatio(ratio(-1n, 3n), 2)).toBe('-0.33');
    expect(fmtRatio(ratio(5n, 200n), 2)).toBe('0.03'); // 0.025
    expect(fmtRatio(ratio(-5n, 200n), 2)).toBe('-0.03');
    expect(fmtRatio(ratio(7n, 1n), 0)).toBe('7');
    expect(fmtRatio(ratio(1n, 8n), 4)).toBe('0.1250');
  });
});

describe('contribution and margin (never net profit)', () => {
  it('1,000,000 revenue minus 400,000 cost is 600,000 and 60.00 percent', () => {
    const c = contribution({ revenueMinor: 1_000_000n, costMinor: 400_000n, currency: 'EGP' });
    expect(val(c)).toBe('600000');
    expect(c.status === 'OK' && c.label).toBe('CONTRIBUTION_MARGIN_NOT_NET_PROFIT');
    expect(val(contributionMarginPct({ revenueMinor: 1_000_000n, costMinor: 400_000n, currency: 'EGP' }))).toBe('60.00');
  });
  it('2/3 margin rounds to 66.67', () => {
    expect(val(contributionMarginPct({ revenueMinor: 3n, costMinor: 1n, currency: 'EGP' }))).toBe('66.67');
  });
  it('missing cost is UNAVAILABLE, never equal to revenue', () => {
    expect(val(contribution({ revenueMinor: 1_000n, costMinor: null, currency: 'EGP' }))).toBe('UNAVAILABLE:MISSING_INPUT');
    expect(val(contributionMarginPct({ revenueMinor: 1_000n, costMinor: undefined, currency: 'EGP' }))).toBe('UNAVAILABLE:MISSING_INPUT');
  });
  it('zero or negative revenue makes the percent UNAVAILABLE', () => {
    expect(val(contributionMarginPct({ revenueMinor: 0n, costMinor: 5n, currency: 'EGP' }))).toBe('UNAVAILABLE:ZERO_DENOMINATOR');
    expect(val(contributionMarginPct({ revenueMinor: -10n, costMinor: 5n, currency: 'EGP' }))).toBe('UNAVAILABLE:NEGATIVE_DENOMINATOR');
  });
  it('rejects an invalid currency code', () => {
    expect(val(contribution({ revenueMinor: 1n, costMinor: 1n, currency: 'egp' }))).toBe('UNAVAILABLE:INVALID_INPUT');
  });
});

describe('ARPC', () => {
  it('1,234,500 over 7 orgs is 176357.14 and not reliable below the sample floor', () => {
    const k = arpc({ paidRevenueMinor: 1_234_500n, payingOrgs: 7, currency: 'EGP' });
    expect(val(k)).toBe('176357.14');
    expect(k.status === 'OK' && k.reliable).toBe(false);
  });
  it('zero, missing and invalid denominators', () => {
    expect(val(arpc({ paidRevenueMinor: 100n, payingOrgs: 0, currency: 'EGP' }))).toBe('UNAVAILABLE:ZERO_DENOMINATOR');
    expect(val(arpc({ paidRevenueMinor: 100n, payingOrgs: null, currency: 'EGP' }))).toBe('UNAVAILABLE:MISSING_INPUT');
    expect(val(arpc({ paidRevenueMinor: 100n, payingOrgs: -1, currency: 'EGP' }))).toBe('UNAVAILABLE:INVALID_INPUT');
    expect(val(arpc({ paidRevenueMinor: 100n, payingOrgs: 1.5, currency: 'EGP' }))).toBe('UNAVAILABLE:INVALID_INPUT');
    expect(val(arpc({ paidRevenueMinor: -100n, payingOrgs: 2, currency: 'EGP' }))).toBe('UNAVAILABLE:INVALID_INPUT');
  });
});

describe('CAC split paid versus blended', () => {
  it('paid 5,000,000 / 20 = 250000.00; blended (5,000,000 + 1,500,000) / 24 = 270833.33', () => {
    const s = cacSplit({ paidSpendMinor: 5_000_000n, otherSpendMinor: 1_500_000n, newPayingFromPaid: 20, newPayingTotal: 24, currency: 'EGP' });
    expect(val(s.paid)).toBe('250000.00');
    expect(val(s.blended)).toBe('270833.33');
    expect(s.paid.key).toBe('cac.paid');
    expect(s.blended.key).toBe('cac.blended');
  });
  it('zero paid-attributed customers: paid is UNAVAILABLE, blended still computed', () => {
    const s = cacSplit({ paidSpendMinor: 1_000n, otherSpendMinor: 500n, newPayingFromPaid: 0, newPayingTotal: 3, currency: 'EGP' });
    expect(val(s.paid)).toBe('UNAVAILABLE:ZERO_DENOMINATOR');
    expect(val(s.blended)).toBe('500.00');
  });
  it('paid-attributed above total is invalid for both', () => {
    const s = cacSplit({ paidSpendMinor: 1n, otherSpendMinor: 1n, newPayingFromPaid: 5, newPayingTotal: 4, currency: 'EGP' });
    expect(val(s.paid)).toBe('UNAVAILABLE:INVALID_INPUT');
    expect(val(s.blended)).toBe('UNAVAILABLE:INVALID_INPUT');
  });
  it('missing spend and estimated spend', () => {
    expect(val(cacPaid({ paidSpendMinor: null, newPayingFromPaid: 5, currency: 'EGP' }))).toBe('UNAVAILABLE:MISSING_INPUT');
    const est = cacBlended({ totalSpendMinor: 1_000n, newPayingTotal: 20, currency: 'EGP', spendBasis: 'ESTIMATED' });
    expect(est.status === 'OK' && est.reliable).toBe(false);
  });
});

describe('churn needs measured history', () => {
  it('2 of 40 over 6 months is 0.0500', () => {
    expect(val(monthlyChurn({ lostOrgs: 2, orgsAtStart: 40, monthsOfHistory: 6 }))).toBe('0.0500');
  });
  it('missing history and zero base are UNAVAILABLE', () => {
    expect(val(monthlyChurn({ lostOrgs: 2, orgsAtStart: 40, monthsOfHistory: 2 }))).toBe('UNAVAILABLE:INSUFFICIENT_HISTORY');
    expect(val(monthlyChurn({ lostOrgs: 2, orgsAtStart: 40, monthsOfHistory: null }))).toBe('UNAVAILABLE:INSUFFICIENT_HISTORY');
    expect(val(monthlyChurn({ lostOrgs: 0, orgsAtStart: 0, monthsOfHistory: 6 }))).toBe('UNAVAILABLE:ZERO_DENOMINATOR');
    expect(val(monthlyChurn({ lostOrgs: 5, orgsAtStart: 4, monthsOfHistory: 6 }))).toBe('UNAVAILABLE:INVALID_INPUT');
    expect(val(monthlyChurn({ lostOrgs: undefined, orgsAtStart: 4, monthsOfHistory: 6 }))).toBe('UNAVAILABLE:MISSING_INPUT');
  });
});

describe('LTV and LTV/CAC', () => {
  const a = arpc({ paidRevenueMinor: 4_000_000n, payingOrgs: 20, currency: 'EGP' }); // 200000.00
  const m = contributionMarginPct({ revenueMinor: 1_000_000n, costMinor: 400_000n, currency: 'EGP' }); // 60.00
  const churn = monthlyChurn({ lostOrgs: 2, orgsAtStart: 40, monthsOfHistory: 6 }); // 0.05
  it('200000 x 0.60 / 0.05 = 2,400,000.00', () => {
    expect(val(ltvProvider({ arpc: a, marginPct: m, churn }))).toBe('2400000.00');
  });
  it('zero churn never yields an infinite LTV', () => {
    const zero = monthlyChurn({ lostOrgs: 0, orgsAtStart: 40, monthsOfHistory: 6 });
    expect(val(ltvProvider({ arpc: a, marginPct: m, churn: zero }))).toBe('UNAVAILABLE:ZERO_CHURN_NO_FINITE_LTV');
  });
  it('missing churn history or non-positive margin makes LTV UNAVAILABLE', () => {
    const short = monthlyChurn({ lostOrgs: 2, orgsAtStart: 40, monthsOfHistory: 1 });
    expect(val(ltvProvider({ arpc: a, marginPct: m, churn: short }))).toBe('UNAVAILABLE:OPERAND_UNAVAILABLE');
    const neg = contributionMarginPct({ revenueMinor: 100n, costMinor: 150n, currency: 'EGP' });
    expect(val(ltvProvider({ arpc: a, marginPct: neg, churn }))).toBe('UNAVAILABLE:NON_POSITIVE_MARGIN');
  });
  it('LTV/CAC = 2,400,000 / 270,833.33 = 8.86 when both are reliable', () => {
    const ltv = ltvProvider({ arpc: a, marginPct: m, churn });
    const cac = cacSplit({ paidSpendMinor: 5_000_000n, otherSpendMinor: 1_500_000n, newPayingFromPaid: 20, newPayingTotal: 24, currency: 'EGP' }).blended;
    expect(val(ltvToCac({ ltv, cac }))).toBe('8.86');
  });
  it('LTV/CAC is withheld when CAC is not reliable (5 customers) or LTV is estimated', () => {
    const ltv = ltvProvider({ arpc: a, marginPct: m, churn });
    const small = cacBlended({ totalSpendMinor: 1_000_000n, newPayingTotal: 5, currency: 'EGP' });
    expect(val(ltvToCac({ ltv, cac: small }))).toBe('UNAVAILABLE:OPERAND_NOT_RELIABLE');
    const estMargin = contributionMarginPct({ revenueMinor: 1_000_000n, costMinor: 400_000n, currency: 'EGP', basis: 'ESTIMATED' });
    const ltvEst = ltvProvider({ arpc: a, marginPct: estMargin, churn });
    const cac = cacBlended({ totalSpendMinor: 6_500_000n, newPayingTotal: 24, currency: 'EGP' });
    expect(val(ltvToCac({ ltv: ltvEst, cac }))).toBe('UNAVAILABLE:OPERAND_NOT_RELIABLE');
  });
  it('LTV/CAC refuses mixed currencies and unavailable operands', () => {
    const ltv = ltvProvider({ arpc: a, marginPct: m, churn });
    const usd = cacBlended({ totalSpendMinor: 6_500_000n, newPayingTotal: 24, currency: 'USD' });
    expect(val(ltvToCac({ ltv, cac: usd }))).toBe('UNAVAILABLE:CURRENCY_MIX');
    expect(val(ltvToCac({ ltv, cac: cacBlended({ totalSpendMinor: 1n, newPayingTotal: 0, currency: 'EGP' }) }))).toBe('UNAVAILABLE:OPERAND_UNAVAILABLE');
  });
});

describe('payback', () => {
  const cac = cacBlended({ totalSpendMinor: 6_500_000n, newPayingTotal: 24, currency: 'EGP' });
  it('270,833.33 / 50,000 = 5.4 months', () => {
    expect(val(paybackMonths({ cac, monthlyContributionPerOrgMinor: 50_000n, currency: 'EGP' }))).toBe('5.4');
  });
  it('requires positive contribution', () => {
    expect(val(paybackMonths({ cac, monthlyContributionPerOrgMinor: 0n, currency: 'EGP' }))).toBe('UNAVAILABLE:NON_POSITIVE_CONTRIBUTION');
    expect(val(paybackMonths({ cac, monthlyContributionPerOrgMinor: -5n, currency: 'EGP' }))).toBe('UNAVAILABLE:NON_POSITIVE_CONTRIBUTION');
    expect(val(paybackMonths({ cac, monthlyContributionPerOrgMinor: null, currency: 'EGP' }))).toBe('UNAVAILABLE:MISSING_INPUT');
  });
});

describe('currencies are never summed', () => {
  it('groups per currency', () => {
    const m = sumPerCurrency([{ currency: 'EGP', v: 10n }, { currency: 'USD', v: 4n }, { currency: 'EGP', v: 5n }], (r) => r.v);
    expect(m.get('EGP')).toBe(15n);
    expect(m.get('USD')).toBe(4n);
  });
  it('a mix reports NO_APPROVED_CONVERSION_POLICY, a single currency reports nothing', () => {
    expect(val(combinedAcrossCurrencies(['EGP', 'USD']) as Kpi)).toBe('UNAVAILABLE:NO_APPROVED_CONVERSION_POLICY');
    expect(combinedAcrossCurrencies(['EGP', 'EGP'])).toBeNull();
  });
});

describe('flag and serialization', () => {
  it('is OFF unless explicitly true or 1', () => {
    expect(unitEconomicsEnabled({})).toBe(false);
    expect(unitEconomicsEnabled({ CONTROL_CENTER_UNIT_ECONOMICS_ENABLED: 'yes' })).toBe(false);
    expect(unitEconomicsEnabled({ CONTROL_CENTER_UNIT_ECONOMICS_ENABLED: 'true' })).toBe(true);
  });
  it('serializes to JSON without bigint', () => {
    expect(() => JSON.stringify(serializeKpi(contribution({ revenueMinor: 5n, costMinor: 1n, currency: 'EGP' })))).not.toThrow();
  });
});
