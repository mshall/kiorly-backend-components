import { describe, expect, it, jest } from '@jest/globals';
import type { RoleAssignment } from '../auth/scoped-role-assignments';
import type { BillingSubscriptionProjection } from './billing-read-contracts';
import { validateSubscriptionRow } from './partner-read-contracts';
import { PROV_REVENUE_COPY } from './control-center-provider-revenue-copy';
import {
  PROV_REVENUE_DEFINITION,
  PROV_REVENUE_ENV,
  authorizeRevenueView,
  buildProviderRevenueBlock,
  expansionOpportunities,
  providerRevenueEnabled,
  rowsForOrganisation,
  unavailableRevenueSource,
  type RevenueOrgRef,
  type RevenueSourceRead,
} from './control-center-provider-revenue';
import { revenueBlockForProfile } from './control-center-provider-revenue.service';

const NOW = new Date('2027-01-10T12:00:00Z');
const ASOF = '2027-01-10T11:00:00Z'; // one hour old
const ORG: RevenueOrgRef = { orgRef: 'org_d1', market: 'EG', canonicalOrgId: 'can_1', product: 'DENTAL' };

const row = (o: Partial<BillingSubscriptionProjection> = {}): BillingSubscriptionProjection => ({
  schema: 'kiorly.billing-subscription-projection.v1',
  canonicalOrgId: 'can_1',
  subscriptionId: 'sub_x',
  subscriptionStatus: 'ACTIVE',
  product: 'Kiorly Dental',
  vertical: 'DENTAL',
  country: 'EG',
  currency: 'EGP',
  planVersion: 'v1',
  contractualTerms: null,
  contractedRecurringMinor: 100_000,
  billingInterval: 'MONTHLY',
  effectiveAt: '2026-06-01T00:00:00Z',
  trialEndsAt: null,
  renewalAt: '2027-02-01T00:00:00Z',
  discounts: null,
  addOns: null,
  invoiceRefs: null,
  cancelExpandContract: null,
  revenueKind: 'contracted_authoritative',
  authority: 'authoritative',
  sourceFreshness: 'request_time',
  reasonCode: null,
  limitation: 'fixture',
  asOf: ASOF,
  ...o,
});

const src = (rows: BillingSubscriptionProjection[], o: Partial<RevenueSourceRead> = {}): RevenueSourceRead => ({
  ok: true, reasonCode: null, freshness: 'request_time', fetchedAt: ASOF, asOf: ASOF, rows, droppedRows: 0, noBillingSor: false, ...o,
});

const seat = (o: Partial<RoleAssignment> = {}): RoleAssignment => ({
  role: 'kiorly_finance', productScope: 'business', countries: ['EG'], verticals: ['*'], status: 'ACTIVE', ...o,
});
const allowAll = { allow: true as const, rowAllowed: () => true };

describe('provider revenue: flag', () => {
  it('is OFF by default and only true/1/on enable it', () => {
    expect(providerRevenueEnabled({})).toBe(false);
    expect(providerRevenueEnabled({ [PROV_REVENUE_ENV]: 'yes' })).toBe(false);
    for (const v of ['true', '1', 'ON', ' True ']) expect(providerRevenueEnabled({ [PROV_REVENUE_ENV]: v })).toBe(true);
  });
});

describe('provider revenue: metric definition and totals (hand computed)', () => {
  // Hand arithmetic: EGP paid = 150000 + 50000 = 200000; ARR = 12 x 200000 = 2400000.
  // EGP at-risk = PAST_DUE 70000 + READ_ONLY 10000 = 80000; at-risk ARR = 960000. USD GRACE 2000 -> ARR 24000.
  // Trial 30000 and cancelled 99999 never count.
  const rows = [
    row({ subscriptionId: 's1', contractedRecurringMinor: 150_000, discounts: [{ code: 'LAUNCH', amountMinor: 15_000, note: 'launch' }], invoiceRefs: ['inv_1', 'inv_2'] }),
    row({ subscriptionId: 's2', contractedRecurringMinor: 50_000 }),
    row({ subscriptionId: 's3', subscriptionStatus: 'PAST_DUE', contractedRecurringMinor: 70_000 }),
    row({ subscriptionId: 's3b', subscriptionStatus: 'READ_ONLY', contractedRecurringMinor: 10_000 }),
    row({ subscriptionId: 's4', subscriptionStatus: 'TRIALING', contractedRecurringMinor: 30_000, trialEndsAt: '2027-01-20T00:00:00Z' }),
    row({ subscriptionId: 's5', subscriptionStatus: 'GRACE', currency: 'USD', contractedRecurringMinor: 2_000 }),
    row({ subscriptionId: 's6', subscriptionStatus: 'CANCELLED', contractedRecurringMinor: 99_999 }),
  ];
  const block = buildProviderRevenueBlock({ org: ORG, source: src(rows), auth: allowAll, now: NOW });

  it('counts ACTIVE only as paid MRR; PAST_DUE/GRACE/READ_ONLY are at-risk; trial and cancelled never count', () => {
    expect(block.status).toBe('VERIFIED');
    expect(block.totalsByCurrency).toEqual([
      { currency: 'EGP', paidMrrMinor: 200_000, paidArrMinor: 2_400_000, atRiskMrrMinor: 80_000, atRiskArrMinor: 960_000, paidSubscriptions: 2, atRiskSubscriptions: 2 },
      { currency: 'USD', paidMrrMinor: 0, paidArrMinor: 0, atRiskMrrMinor: 2_000, atRiskArrMinor: 24_000, paidSubscriptions: 0, atRiskSubscriptions: 1 },
    ]);
    const cls = Object.fromEntries(block.subscriptions.map((s) => [s.subscriptionId, s.mrrClass]));
    expect(cls).toEqual({ s1: 'PAID', s2: 'PAID', s3: 'AT_RISK', s3b: 'AT_RISK', s4: 'EXCLUDED', s5: 'AT_RISK', s6: 'EXCLUDED' });
  });

  it('records the open founder decision as NEEDS_FOUNDER with the conservative choice', () => {
    expect(block.definition.founderDecision).toBe('NEEDS_FOUNDER');
    expect(PROV_REVENUE_DEFINITION.paidMrrStatuses).toEqual(['ACTIVE']);
    expect(PROV_REVENUE_DEFINITION.atRiskStatuses).toEqual(['PAST_DUE', 'GRACE', 'READ_ONLY']);
    expect(block.metric.mrrKey).toBe('saas.mrr.contracted');
  });

  it('never sums across currencies and preserves the original currency per row', () => {
    const currencies = block.totalsByCurrency!.map((t) => t.currency);
    expect(currencies).toEqual(['EGP', 'USD']);
    expect(block.subscriptions.find((s) => s.subscriptionId === 's5')!.currency).toBe('USD');
    // A naive cross-currency sum would be 202000 (paid+at-risk both mixed); it must appear nowhere.
    expect(JSON.stringify(block.totalsByCurrency)).not.toContain('282000');
    expect(JSON.stringify(block.totalsByCurrency)).not.toContain('82000');
  });

  it('shows renewal date, discount and invoice references with explicit states', () => {
    const s1 = block.subscriptions.find((s) => s.subscriptionId === 's1')!;
    expect(s1.renewalAt).toBe('2027-02-01T00:00:00Z');
    expect(s1.renewalState).toBe('KNOWN');
    expect(s1.discount).toEqual({ state: 'REPORTED', items: [{ code: 'LAUNCH', amountMinor: 15_000, note: 'launch' }], totalMinor: 15_000 });
    expect(s1.invoices.refs).toEqual(['inv_1', 'inv_2']);
    expect(s1.invoices.outstandingAmountMinor).toBeNull();
    expect(s1.invoices.outstandingState).toBe('UNAVAILABLE');
    const s2 = block.subscriptions.find((s) => s.subscriptionId === 's2')!;
    expect(s2.discount).toEqual({ state: 'NOT_REPORTED', items: [], totalMinor: null });
    expect(s2.invoices.state).toBe('NOT_REPORTED');
  });

  it('a discount with an unknown amount gives total null, not zero', () => {
    const b = buildProviderRevenueBlock({
      org: ORG, auth: allowAll, now: NOW,
      source: src([row({ discounts: [{ code: 'A', amountMinor: 100, note: '' }, { code: 'B', amountMinor: null, note: '' }] })]),
    });
    expect(b.subscriptions[0]!.discount.totalMinor).toBeNull();
  });

  it('a missing renewal date is NOT_REPORTED (null), not an invented date', () => {
    const b = buildProviderRevenueBlock({ org: ORG, auth: allowAll, now: NOW, source: src([row({ renewalAt: null })]) });
    expect(b.subscriptions[0]!.renewalAt).toBeNull();
    expect(b.subscriptions[0]!.renewalState).toBe('NOT_REPORTED');
    expect(b.subscriptions[0]!.rowReasons).toContain('RENEWAL_NOT_REPORTED');
  });
});

describe('provider revenue: statuses and freshness', () => {
  const one = [row()];
  it('VERIFIED with fresh authoritative rows and a source age', () => {
    const b = buildProviderRevenueBlock({ org: ORG, source: src(one), auth: allowAll, now: NOW });
    expect(b.status).toBe('VERIFIED');
    expect(b.source.ageSeconds).toBe(3600); // 12:00 minus 11:00
    expect(b.source.staleAfterSeconds).toBe(86_400);
    expect(b.source.freshness).toBe('request_time');
  });
  it('STALE when the source was served from cache after a failure', () => {
    const b = buildProviderRevenueBlock({ org: ORG, source: src(one, { freshness: 'cached_stale_ok' }), auth: allowAll, now: NOW });
    expect(b.status).toBe('STALE');
    expect(b.statusReasons).toContain('SOURCE_CACHED_STALE');
    expect(b.totalsByCurrency).not.toBeNull();
  });
  it('STALE when the snapshot is older than 24 hours (25 hours old)', () => {
    const b = buildProviderRevenueBlock({ org: ORG, source: src(one, { asOf: '2027-01-09T11:00:00Z' }), auth: allowAll, now: NOW });
    expect(b.status).toBe('STALE');
    expect(b.statusReasons).toContain('SNAPSHOT_OLDER_THAN_THRESHOLD');
    expect(b.source.ageSeconds).toBe(25 * 3600);
  });
  it('exactly 24 hours old is still fresh', () => {
    const b = buildProviderRevenueBlock({ org: ORG, source: src(one, { asOf: '2027-01-09T12:00:00Z' }), auth: allowAll, now: NOW });
    expect(b.status).toBe('VERIFIED');
  });
  it('STALE when freshness cannot be proven', () => {
    const b = buildProviderRevenueBlock({ org: ORG, source: src(one, { freshness: 'unknown' }), auth: allowAll, now: NOW });
    expect(b.status).toBe('STALE');
  });
  it('PARTIAL when rows were dropped as malformed', () => {
    const b = buildProviderRevenueBlock({ org: ORG, source: src(one, { droppedRows: 2 }), auth: allowAll, now: NOW });
    expect(b.status).toBe('PARTIAL');
    expect(b.statusReasons).toContain('ROWS_DROPPED_SCHEMA');
  });
  it('PARTIAL when a row is an estimate; the estimate carries no MRR', () => {
    const est = row({ subscriptionId: 'est', revenueKind: 'contracted_estimated', authority: 'estimated', contractedRecurringMinor: 777_000 });
    const b = buildProviderRevenueBlock({ org: ORG, source: src([row({ contractedRecurringMinor: 100_000 }), est]), auth: allowAll, now: NOW });
    expect(b.status).toBe('PARTIAL');
    expect(b.totalsByCurrency).toEqual([
      { currency: 'EGP', paidMrrMinor: 100_000, paidArrMinor: 1_200_000, atRiskMrrMinor: 0, atRiskArrMinor: 0, paidSubscriptions: 1, atRiskSubscriptions: 0 },
    ]);
    const e = b.subscriptions.find((s) => s.subscriptionId === 'est')!;
    expect(e.contractedRecurringMinor).toBeNull();
    expect(e.mrrClass).toBe('EXCLUDED');
  });
  it('precedence: STALE wins over PARTIAL, both reasons listed', () => {
    const b = buildProviderRevenueBlock({ org: ORG, source: src(one, { freshness: 'cached_stale_ok', droppedRows: 1 }), auth: allowAll, now: NOW });
    expect(b.status).toBe('STALE');
    expect(b.statusReasons).toEqual(expect.arrayContaining(['SOURCE_CACHED_STALE', 'ROWS_DROPPED_SCHEMA']));
  });
  it.each([
    ['unconfigured door', unavailableRevenueSource('NOT_CONFIGURED'), 'NOT_CONFIGURED'],
    ['open circuit', unavailableRevenueSource('CIRCUIT_OPEN'), 'CIRCUIT_OPEN'],
    ['invalid schema', unavailableRevenueSource('INVALID_SCHEMA'), 'INVALID_SCHEMA'],
    ['no billing SoR declared', src([], { noBillingSor: true }), 'NO_SAAS_BILLING_SOR'],
    ['org has no row', src([row({ canonicalOrgId: 'can_other' })]), 'NO_SUBSCRIPTION_ROW_FOR_ORG'],
  ])('UNAVAILABLE with null totals (never zero): %s', (_n, source, reason) => {
    const b = buildProviderRevenueBlock({ org: ORG, source, auth: allowAll, now: NOW });
    expect(b.status).toBe('UNAVAILABLE');
    expect(b.statusReasons).toEqual([reason]);
    expect(b.totalsByCurrency).toBeNull();
    expect(b.subscriptions).toEqual([]);
    expect(b.opportunities).toEqual([]);
  });
  it('UNAVAILABLE when no source was supplied at all, and when the product has no billing door', () => {
    expect(buildProviderRevenueBlock({ org: ORG, source: null, auth: allowAll, now: NOW }).statusReasons).toEqual(['NOT_CONFIGURED']);
    const b = buildProviderRevenueBlock({ org: { ...ORG, product: 'OPTICS' }, source: src([row()]), auth: allowAll, now: NOW });
    expect(b.status).toBe('UNAVAILABLE');
    expect(b.statusReasons).toEqual(['NO_BILLING_DOOR_FOR_PRODUCT']);
  });
  it('carries no clinical data and states it', () => {
    const b = buildProviderRevenueBlock({ org: ORG, source: src(one), auth: allowAll, now: NOW });
    expect(b.clinical).toBe('DENIED');
    expect(b.privacy).toBe('COMMERCIAL_METADATA_ONLY');
  });
});

describe('provider revenue: organisation matching', () => {
  it('matches by canonical org id only: another org (even same name), null owner and wrong market never share revenue', () => {
    const rows = [
      row({ subscriptionId: 'mine' }),
      row({ subscriptionId: 'other_org', canonicalOrgId: 'can_2' }),
      row({ subscriptionId: 'no_owner', canonicalOrgId: null }),
      row({ subscriptionId: 'sa', country: 'SA' }),
      row({ subscriptionId: 'wrong_vertical', vertical: 'PHARMACY' }),
    ];
    expect(rowsForOrganisation(ORG, rows).map((r) => r.subscriptionId)).toEqual(['mine']);
  });
  it('a subscription id equal to the org ref does not attach the row to the org', () => {
    const r = row({ subscriptionId: 'org_d1', canonicalOrgId: 'can_9' });
    expect(rowsForOrganisation(ORG, [r])).toEqual([]);
  });
  it('Clinic org sees Clinic and Nursing rows; Nurse org sees Nursing rows only', () => {
    const rows = [row({ subscriptionId: 'c', vertical: 'CLINIC' }), row({ subscriptionId: 'n', vertical: 'NURSING' })];
    expect(rowsForOrganisation({ ...ORG, product: 'CLINIC' }, rows).map((r) => r.subscriptionId)).toEqual(['c', 'n']);
    expect(rowsForOrganisation({ ...ORG, product: 'NURSE' }, rows).map((r) => r.subscriptionId)).toEqual(['n']);
  });
  it('row-level authorization filters rows the seat does not cover', () => {
    const only = { allow: true as const, rowAllowed: (r: { vertical: string }) => r.vertical === 'DENTAL' };
    const rows = [row({ subscriptionId: 'a' })];
    const b = buildProviderRevenueBlock({ org: { ...ORG, product: 'CLINIC' }, source: src([...rows, row({ subscriptionId: 'c', vertical: 'CLINIC' })]), auth: only, now: NOW });
    // CLINIC org: DENTAL row is not its vertical, CLINIC row is filtered by the seat: nothing left.
    expect(b.status).toBe('UNAVAILABLE');
  });
});

describe('provider revenue: expansion opportunities (deterministic, POTENTIAL only)', () => {
  const rows = [
    row({ subscriptionId: 't1', subscriptionStatus: 'TRIALING', contractedRecurringMinor: 30_000 }),
    row({ subscriptionId: 'e1', contractedRecurringMinor: 100_000, cancelExpandContract: { cancelAtPeriodEnd: false, expansionMinor: 25_000, contractionMinor: null } }),
    row({ subscriptionId: 'r1', subscriptionStatus: 'PAST_DUE', contractedRecurringMinor: 70_000 }),
    row({ subscriptionId: 'r2', subscriptionStatus: 'GRACE', currency: 'USD', contractedRecurringMinor: 2_000 }),
    row({ subscriptionId: 'x', subscriptionStatus: 'CANCELLED', contractedRecurringMinor: 5_000, cancelExpandContract: { cancelAtPeriodEnd: null, expansionMinor: 9_000, contractionMinor: null } }),
    row({ subscriptionId: 'zero', subscriptionStatus: 'TRIALING', contractedRecurringMinor: 0 }),
    row({ subscriptionId: 'est', subscriptionStatus: 'TRIALING', revenueKind: 'contracted_estimated', authority: 'estimated', contractedRecurringMinor: 40_000 }),
  ];
  const opps = expansionOpportunities(rows);
  it('applies the three rules in a stable order with exact amounts', () => {
    expect(opps.map((o) => [o.ruleId, o.subscriptionId, o.currency, o.potentialMonthlyMinor])).toEqual([
      ['TRIAL_CONVERSION', 't1', 'EGP', 30_000],
      ['PRODUCT_REPORTED_EXPANSION', 'e1', 'EGP', 25_000],
      ['AT_RISK_RECOVERY', 'r1', 'EGP', 70_000],
      ['AT_RISK_RECOVERY', 'r2', 'USD', 2_000],
    ]);
  });
  it('labels every item POTENTIAL, not contracted, with an eligibility basis; excludes cancelled, zero and estimated rows', () => {
    for (const o of opps) {
      expect(o.label).toBe('POTENTIAL');
      expect(o.contracted).toBe(false);
      expect(o.eligibilityBasis.length).toBeGreaterThan(20);
    }
    expect(opps.some((o) => ['x', 'zero', 'est'].includes(o.subscriptionId ?? ''))).toBe(false);
  });
  it('is deterministic and does not change MRR', () => {
    expect(expansionOpportunities([...rows].reverse())).toEqual(opps);
    const b = buildProviderRevenueBlock({ org: ORG, source: src(rows), auth: allowAll, now: NOW });
    expect(b.totalsByCurrency!.find((t) => t.currency === 'EGP')!.paidMrrMinor).toBe(100_000);
  });
});

describe('provider revenue: authorization deny matrix', () => {
  const asSeats = (roles: string[], seats: RoleAssignment[]) => ({ roles, assignments: seats });
  const deny = (p: Parameters<typeof authorizeRevenueView>[0], org: RevenueOrgRef = ORG) => {
    const a = authorizeRevenueView(p, org, NOW);
    return a.allow ? 'ALLOWED' : a.reason;
  };

  it('legacy flat roles: only roles with BUSINESS_FINANCE read pass', () => {
    for (const r of ['kiorly_finance', 'kiorly_ops', 'kiorly_admin', 'business_super_admin', 'platform_owner']) {
      expect(deny({ roles: [r] })).toBe('ALLOWED');
    }
    for (const r of ['kiorly_support', 'kiorly_sales', 'kiorly_legal', 'kiorly_marketing', 'finance', 'support', 'patient']) {
      expect(deny({ roles: [r] })).toBe('NO_FINANCE_SCOPE');
    }
  });
  it('seat in force, in scope: allowed', () => {
    expect(deny(asSeats(['kiorly_finance'], [seat()]))).toBe('ALLOWED');
  });
  it('out-of-scope country is denied', () => {
    expect(deny(asSeats(['kiorly_finance'], [seat({ countries: ['SA'] })]))).toBe('MARKET_OUT_OF_SCOPE');
  });
  it('out-of-scope organisation and tenant are denied', () => {
    expect(deny(asSeats(['kiorly_finance'], [seat({ organizations: ['can_other'] })]))).toBe('ORG_OUT_OF_SCOPE');
    expect(deny(asSeats(['kiorly_finance'], [seat({ tenants: ['tn_other'] })]))).toBe('ORG_OUT_OF_SCOPE');
    expect(deny(asSeats(['kiorly_finance'], [seat({ organizations: ['can_1'], tenants: ['org_d1'] })]))).toBe('ALLOWED');
  });
  it('an org-restricted seat does not match an org with no canonical id (fail closed)', () => {
    expect(deny(asSeats(['kiorly_finance'], [seat({ organizations: ['can_1'] })]), { ...ORG, canonicalOrgId: null })).toBe('ORG_OUT_OF_SCOPE');
  });
  it('out-of-scope product (vertical) is denied; matching vertical is allowed', () => {
    expect(deny(asSeats(['kiorly_finance'], [seat({ verticals: ['PHARMACY'] })]))).toBe('PRODUCT_OUT_OF_SCOPE');
    expect(deny(asSeats(['kiorly_finance'], [seat({ verticals: ['dental'] })]))).toBe('ALLOWED');
  });
  it('product-limited staff: a marketplace-scoped finance seat holds no BUSINESS_FINANCE', () => {
    expect(deny(asSeats(['kiorly_finance'], [seat({ productScope: 'marketplace' })]))).toBe('NO_FINANCE_SCOPE');
  });
  it('a product-limited seat sees only its own product rows', () => {
    const a = authorizeRevenueView(asSeats(['kiorly_finance'], [seat({ verticals: ['DENTAL'] })]), { ...ORG, product: 'CLINIC' }, NOW);
    expect(a.allow).toBe(false);
    const d = authorizeRevenueView(asSeats(['kiorly_finance'], [seat({ verticals: ['DENTAL'] })]), ORG, NOW);
    expect(d.allow && d.rowAllowed({ country: 'EG', vertical: 'DENTAL' })).toBe(true);
    expect(d.allow && d.rowAllowed({ country: 'EG', vertical: 'RADIOLOGY' })).toBe(false);
    expect(d.allow && d.rowAllowed({ country: 'SA', vertical: 'DENTAL' })).toBe(false);
  });
  it('offboarded user: revoked, suspended, expired, not-yet-effective seats and an empty seat list all deny', () => {
    for (const s of [
      seat({ status: 'REVOKED' }),
      seat({ status: 'SUSPENDED' }),
      seat({ status: 'EXPIRED' }),
      seat({ effectiveUntil: '2027-01-01T00:00:00Z' }),
      seat({ effectiveFrom: '2027-02-01T00:00:00Z' }),
    ]) {
      expect(deny(asSeats(['kiorly_finance'], [s]))).toBe('NO_EFFECTIVE_SEAT');
    }
    expect(deny(asSeats(['kiorly_finance'], []))).toBe('NO_EFFECTIVE_SEAT');
    expect(deny(asSeats([], [seat()]))).toBe('NO_EFFECTIVE_SEAT');
    expect(deny(asSeats(['kiorly_support'], [seat()]))).toBe('NO_EFFECTIVE_SEAT'); // seat role not held
  });
  it('a held role without the finance scope is denied even with an in-scope seat', () => {
    expect(deny(asSeats(['kiorly_support'], [seat({ role: 'kiorly_support' })]))).toBe('NO_FINANCE_SCOPE');
  });
  it('seats never cross-multiply: org from seat A with country from seat B is denied', () => {
    const seats = [seat({ organizations: ['can_1'], countries: ['SA'] }), seat({ organizations: ['can_2'], countries: ['EG'] })];
    expect(deny(asSeats(['kiorly_finance'], seats))).toBe('MARKET_OUT_OF_SCOPE');
    const ok = [...seats, seat({ organizations: ['can_1'], countries: ['EG'] })];
    expect(deny(asSeats(['kiorly_finance'], ok))).toBe('ALLOWED');
  });
});

describe('provider revenue: product row validation keeps discounts', () => {
  const raw = (o: Record<string, unknown>) => ({ ...row(), ...o });
  it('parses well-formed discount lines', () => {
    const v = validateSubscriptionRow(raw({ discounts: [{ code: 'D1', amountMinor: 500, note: 'n' }, { code: 'D2', amountMinor: null }] }), ['DENTAL']);
    expect(v!.discounts).toEqual([{ code: 'D1', amountMinor: 500, note: 'n' }, { code: 'D2', amountMinor: null, note: '' }]);
  });
  it('treats absent or malformed discounts as not reported (null), never an empty list', () => {
    expect(validateSubscriptionRow(raw({ discounts: undefined }), ['DENTAL'])!.discounts).toBeNull();
    expect(validateSubscriptionRow(raw({ discounts: 'x' }), ['DENTAL'])!.discounts).toBeNull();
    expect(validateSubscriptionRow(raw({ discounts: [{ code: 1 }] }), ['DENTAL'])!.discounts).toBeNull();
    expect(validateSubscriptionRow(raw({ discounts: [{ code: 'a', amountMinor: -5 }] }), ['DENTAL'])!.discounts).toBeNull();
  });
});

describe('provider revenue: orchestration', () => {
  const okOutcome = (rows: BillingSubscriptionProjection[]) => ({
    ok: true as const, kind: 'dental' as const, freshness: 'request_time' as const, fetchedAt: ASOF, attempts: 1,
    data: { kind: 'dental' as const, market: 'EG', asOf: ASOF, rows, droppedRows: 0, unavailable: [], noBillingSor: false },
  });
  const mk = (outcome: unknown) => {
    const billing = jest.fn(async (..._a: unknown[]) => outcome as never);
    const audit = jest.fn(async (..._a: unknown[]) => undefined);
    return { billing, audit, deps: { partners: { billing }, audit } };
  };
  const on = { [PROV_REVENUE_ENV]: 'true' } as NodeJS.ProcessEnv;

  it('flag OFF: no block, no source call, no audit', async () => {
    const m = mk(okOutcome([row()]));
    expect(await revenueBlockForProfile(m.deps, { roles: ['kiorly_finance'] }, ORG, NOW, {})).toBeUndefined();
    expect(m.billing).not.toHaveBeenCalled();
    expect(m.audit).not.toHaveBeenCalled();
  });
  it('denied caller: no block, source never read, denial audited with a reason and no figures', async () => {
    const m = mk(okOutcome([row()]));
    expect(await revenueBlockForProfile(m.deps, { roles: ['kiorly_support'] }, ORG, NOW, on)).toBeUndefined();
    expect(m.billing).not.toHaveBeenCalled();
    expect(m.audit).toHaveBeenCalledWith('provider_360.revenue_denied', { reason: 'NO_FINANCE_SCOPE', flag: PROV_REVENUE_ENV });
  });
  it('allowed caller: reads the dental door for the org market and returns a VERIFIED block', async () => {
    const m = mk(okOutcome([row({ contractedRecurringMinor: 123_400 })]));
    const b = await revenueBlockForProfile(m.deps, { roles: ['kiorly_finance'] }, ORG, NOW, on);
    expect(m.billing).toHaveBeenCalledWith('dental', 'EG');
    expect(b!.status).toBe('VERIFIED');
    expect(b!.totalsByCurrency![0]!.paidMrrMinor).toBe(123_400);
    expect(m.audit).toHaveBeenCalledWith('provider_360.revenue_viewed', expect.objectContaining({ status: 'VERIFIED' }));
  });
  it('failed source read becomes UNAVAILABLE with its reason', async () => {
    const m = mk({ ok: false, kind: 'dental', reasonCode: 'TIMEOUT', limitation: 'x', attempts: 3 });
    const b = await revenueBlockForProfile(m.deps, { roles: ['kiorly_finance'] }, ORG, NOW, on);
    expect(b!.status).toBe('UNAVAILABLE');
    expect(b!.statusReasons).toEqual(['TIMEOUT']);
    expect(b!.totalsByCurrency).toBeNull();
  });
});

describe('provider revenue: copy', () => {
  it('Arabic and English cover every status, class, rule and reason code the block can emit', () => {
    for (const loc of ['en', 'ar'] as const) {
      const c = PROV_REVENUE_COPY[loc];
      expect(Object.keys(c.statuses).sort()).toEqual(['PARTIAL', 'STALE', 'UNAVAILABLE', 'VERIFIED']);
      expect(Object.keys(c.mrrClass).sort()).toEqual(['AT_RISK', 'EXCLUDED', 'PAID']);
      expect(Object.keys(c.rules).sort()).toEqual(['AT_RISK_RECOVERY', 'PRODUCT_REPORTED_EXPANSION', 'TRIAL_CONVERSION']);
    }
    expect(Object.keys(PROV_REVENUE_COPY.ar.reasons).sort()).toEqual(Object.keys(PROV_REVENUE_COPY.en.reasons).sort());
    const emitted = ['NOT_CONFIGURED', 'CIRCUIT_OPEN', 'INVALID_SCHEMA', 'NO_SAAS_BILLING_SOR', 'NO_SUBSCRIPTION_ROW_FOR_ORG', 'NO_BILLING_DOOR_FOR_PRODUCT',
      'SOURCE_CACHED_STALE', 'SOURCE_FRESHNESS_UNKNOWN', 'SNAPSHOT_OLDER_THAN_THRESHOLD', 'SNAPSHOT_AS_OF_MISSING', 'ROWS_DROPPED_SCHEMA',
      'ROW_NOT_AUTHORITATIVE_OR_AMOUNT_MISSING', 'RENEWAL_NOT_REPORTED', 'INVOICE_STATUS_NOT_IN_CONTRACT'];
    for (const k of emitted) {
      expect(PROV_REVENUE_COPY.en.reasons[k]).toBeTruthy();
      expect(PROV_REVENUE_COPY.ar.reasons[k]).toMatch(/[؀-ۿ]/);
    }
  });
  it('contains no legacy brand word', () => {
    const legacy = ['kio', 'rex'].join('');
    expect(JSON.stringify(PROV_REVENUE_COPY).toLowerCase()).not.toContain(legacy);
  });
});
