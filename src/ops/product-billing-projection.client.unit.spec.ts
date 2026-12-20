import { describe, expect, it } from '@jest/globals';
import { PartnerHttpError, PartnerTransientError } from '../common/partner-http';
import {
  PartnerReadRuntime,
  listOrgSubscriptionProjections,
  partnerKindForVertical,
  pickOrgSubscriptionProjection,
  productBillingIngressCatalogue,
  readProductBillingCredential,
  verticalForProductKind,
} from './product-billing-projection.client';

const ENV = {
  KX_CLINIC_BILLING_BASE_URL: 'https://clinic.example/api/v1',
  KX_CLINIC_BILLING_CLIENT_KEY: 'plans-admin-key',
  KX_CLINIC_BILLING_CLIENT_SECRET: 's'.repeat(32),
};

const row = (over: Record<string, unknown> = {}) => ({
  schema: 'kiorly.billing-subscription-projection.v1',
  canonicalOrgId: 'org_a',
  subscriptionId: 'sub_1',
  subscriptionStatus: 'ACTIVE',
  product: 'Kiorly Clinic',
  vertical: 'CLINIC',
  country: 'EG',
  currency: 'EGP',
  planVersion: 'PRO:v1',
  contractualTerms: 'PRO/MONTHLY',
  contractedRecurringMinor: 10000,
  billingInterval: 'MONTHLY',
  effectiveAt: null,
  trialEndsAt: null,
  renewalAt: '2027-01-01T00:00:00.000Z',
  discounts: null,
  addOns: null,
  invoiceRefs: null,
  cancelExpandContract: null,
  revenueKind: 'contracted_authoritative',
  authority: 'authoritative',
  sourceFreshness: 'request_time',
  reasonCode: null,
  limitation: 'test',
  asOf: '2026-12-14T00:00:00.000Z',
  ...over,
});
const snapshot = (rows: unknown[] = [row()]) => ({
  schema: 'kiorly.clinic-billing-read-snapshot.v1',
  asOf: '2026-12-14T00:00:00.000Z',
  market: 'EG',
  subscriptions: rows,
  guards: { neverFabricateZeroForUnavailable: true },
});

function runtime(responses: Array<() => unknown>, over: { now?: () => number; env?: NodeJS.ProcessEnv } = {}) {
  const calls: Array<{ path: string; query: unknown; key: string }> = [];
  const sleeps: number[] = [];
  let i = 0;
  const rt = new PartnerReadRuntime({
    env: () => over.env ?? ENV,
    now: over.now,
    sleep: async (ms) => { sleeps.push(ms); },
    request: async (c, r) => {
      calls.push({ path: r.path, query: r.query, key: c.clientKey });
      const next = responses[Math.min(i++, responses.length - 1)]!;
      return { status: 200, data: next() };
    },
  });
  return { rt, calls, sleeps };
}

describe('CLOSE-017 product partner-read client', () => {
  it('credentials are env-only; unset or weak or non-https → null (vertical stays UNAVAILABLE)', () => {
    expect(readProductBillingCredential('clinic', {})).toBeNull();
    expect(readProductBillingCredential('pharmacy', { KX_PHARMACY_BILLING_BASE_URL: 'https://x' })).toBeNull();
    expect(readProductBillingCredential('dental', { ...ENV, KX_DENTAL_BILLING_BASE_URL: 'http://dental.example', KX_DENTAL_BILLING_CLIENT_KEY: 'k'.repeat(8), KX_DENTAL_BILLING_CLIENT_SECRET: 's'.repeat(24) })).toBeNull();
    expect(readProductBillingCredential('radiology', { KX_RADIOLOGY_BILLING_BASE_URL: 'http://127.0.0.1:4100', KX_RADIOLOGY_BILLING_CLIENT_KEY: 'k'.repeat(8), KX_RADIOLOGY_BILLING_CLIENT_SECRET: 's'.repeat(24) })?.baseUrl).toBe('http://127.0.0.1:4100');
    expect(readProductBillingCredential('clinic', ENV)?.baseUrl).toBe('https://clinic.example/api/v1');
    expect(verticalForProductKind('clinic')).toBe('CLINIC');
    expect(partnerKindForVertical('NURSE')).toBe('clinic');
    expect(partnerKindForVertical('RADIOLOGY')).toBe('radiology');
  });

  it('ingress catalogue covers all five product doors with runtime status (no scaffold label)', () => {
    const cat = productBillingIngressCatalogue(ENV);
    expect(cat.map((c) => c.kind)).toEqual(['clinic', 'pharmacy', 'lab', 'dental', 'radiology']);
    expect(cat.find((c) => c.kind === 'clinic')?.status).toBe('CONFIGURED');
    expect(cat.find((c) => c.kind === 'lab')?.status).toBe('NOT_CONFIGURED');
    expect(cat.find((c) => c.kind === 'clinic')?.verticals).toEqual(['CLINIC', 'NURSING']);
    expect(JSON.stringify(cat)).not.toContain('BUILT_CLIENT_SCAFFOLD');
  });

  it('NOT_CONFIGURED without any network call', async () => {
    const { rt, calls } = runtime([() => snapshot()], { env: {} });
    const r = await rt.billing('clinic', 'eg');
    expect(r.ok).toBe(false);
    expect(!r.ok && r.reasonCode).toBe('NOT_CONFIGURED');
    expect(calls).toHaveLength(0);
  });

  it('signed GET with uppercase market; validated rows returned at request time', async () => {
    const { rt, calls } = runtime([() => snapshot()]);
    const r = await rt.billing('clinic', 'eg');
    expect(calls[0]).toMatchObject({ path: '/marketplace/v1/billing-subscriptions', query: { market: 'EG' }, key: 'plans-admin-key' });
    expect(r.ok && r.freshness).toBe('request_time');
    expect(r.ok && r.data.rows.map((x) => x.canonicalOrgId)).toEqual(['org_a']);
    // Successful HTTP is not completeness — current Clinic envelopes omit the flags.
    expect(r.ok && r.data.completeness?.proven).toBe(false);
  });

  it('retries transient failures with exponential backoff, then succeeds', async () => {
    let n = 0;
    const { rt, sleeps } = runtime([
      () => { n++; throw new PartnerTransientError('timeout', 'TIMEOUT'); },
      () => { n++; throw new PartnerTransientError('HTTP 503', 'HTTP_5XX', 503); },
      () => { n++; return snapshot(); },
    ]);
    const r = await rt.billing('clinic', 'EG');
    expect(r.ok).toBe(true);
    expect(n).toBe(3);
    expect(sleeps).toEqual([250, 500]);
  });

  it('4xx is definitive: no retry, REJECTED_4XX', async () => {
    let n = 0;
    const { rt } = runtime([() => { n++; throw new PartnerHttpError(403, 'MARKET_ADMIN_SCOPE_REQUIRED', {}); }]);
    const r = await rt.billing('clinic', 'EG');
    expect(n).toBe(1);
    expect(!r.ok && r.reasonCode).toBe('REJECTED_4XX');
  });

  it('schema violation → INVALID_SCHEMA (not zero), and bad rows are dropped individually', async () => {
    const bad = runtime([() => ({ subscriptions: [] })]);
    const r1 = await bad.rt.billing('clinic', 'EG');
    expect(!r1.ok && r1.reasonCode).toBe('INVALID_SCHEMA');

    const mixed = runtime([() => snapshot([row(), row({ vertical: 'PHARMACY' }), row({ contractedRecurringMinor: -5 })])]);
    const r2 = await mixed.rt.billing('clinic', 'EG');
    expect(r2.ok && r2.data.rows).toHaveLength(1);
    expect(r2.ok && r2.data.droppedRows).toBe(2);
  });

  it('circuit opens after consecutive failures, serves stale cache within bound, then half-opens', async () => {
    let t = 0;
    let fail = false;
    let n = 0;
    const rt = new PartnerReadRuntime({
      env: () => ENV,
      now: () => t,
      sleep: async () => undefined,
      policy: { retries: 0, breakerThreshold: 2, breakerCooldownMs: 10_000, freshTtlMs: 1_000, maxStaleMs: 5_000 },
      request: async () => {
        n++;
        if (fail) throw new PartnerTransientError('network: down', 'NETWORK');
        return { status: 200, data: snapshot() };
      },
    });
    expect((await rt.billing('clinic', 'EG')).ok).toBe(true);
    fail = true;
    t = 2_000;
    const stale = await rt.billing('clinic', 'EG');
    expect(stale.ok && stale.freshness).toBe('cached_stale_ok');
    t = 3_000;
    await rt.billing('clinic', 'EG');
    expect(rt.breakerState('clinic', '/marketplace/v1/billing-subscriptions')).toBe('open');
    const callsBefore = n;
    t = 6_000; // beyond maxStale, circuit still open → no call, unavailable
    const open = await rt.billing('clinic', 'EG');
    expect(n).toBe(callsBefore);
    expect(!open.ok && open.reasonCode).toBe('CIRCUIT_OPEN');
    t = 14_000;
    expect(rt.breakerState('clinic', '/marketplace/v1/billing-subscriptions')).toBe('half_open');
    fail = false;
    const recovered = await rt.billing('clinic', 'EG');
    expect(recovered.ok && recovered.freshness).toBe('request_time');
    expect(rt.breakerState('clinic', '/marketplace/v1/billing-subscriptions')).toBe('closed');
  });

  it('adoption read clamps the window and validates the privacy envelope', async () => {
    const { rt, calls } = runtime([() => ({
      schema: 'kiorly.adoption-signals-snapshot.v1', asOf: '2026-12-14T00:00:00.000Z', market: 'EG', windowDays: 90,
      guards: { aggregateCountsOnly: true, noPatientOrStaffIdentifiers: true },
      signals: [{ schema: 'kiorly.adoption-signal.v1', canonicalOrgId: 't1', localOrgId: 't1', vertical: 'CLINIC', workflowKind: 'CLINIC_COMPLETED_VISIT', firstWorkflowOn: '2026-11-02', lastWorkflowOn: '2026-12-13', workflowsInWindow: 12, windowDays: 90 }],
    })]);
    const r = await rt.adoption('clinic', 'EG', 400);
    expect(calls[0]?.query).toEqual({ market: 'EG', windowDays: 90 });
    expect(r.ok && r.data.signals[0]?.workflowsInWindow).toBe(12);
  });

  it('picks org rows by canonical id, alias or subscription id; nurse rows satisfy a Clinic hint', () => {
    const snap = { subscriptions: [row({ vertical: 'NURSING', canonicalOrgId: 'tenant_9' })] };
    expect(pickOrgSubscriptionProjection(snap, 'org_x', 'CLINIC', ['tenant_9'])?.vertical).toBe('NURSING');
    expect(pickOrgSubscriptionProjection(snap, 'missing')).toBeNull();
    expect(pickOrgSubscriptionProjection({ subscriptions: [{ schema: 'other' }] }, 'org_a')).toBeNull();
  });

  it('R11-06: concurrent disagreeing subscriptions are listed and not collapsed', () => {
    const snap = {
      subscriptions: [
        row({ subscriptionId: 'sub_1', subscriptionStatus: 'ACTIVE', contractedRecurringMinor: 10000 }),
        row({ subscriptionId: 'sub_2', subscriptionStatus: 'TRIALING', contractedRecurringMinor: 0 }),
      ],
    };
    expect(listOrgSubscriptionProjections(snap, 'org_a')).toHaveLength(2);
    expect(pickOrgSubscriptionProjection(snap, 'org_a')).toBeNull();
  });
});

