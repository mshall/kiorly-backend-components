import { describe, expect, it } from '@jest/globals';
import { unavailableSubscriptionProjection } from './billing-read-contracts';
import {
  assembleOrgLifecycleSnapshot,
  assembleRenewalRetentionOverview,
  billingLifecycleFromProjection,
  buildRenewalCalendar,
  buildRrReport,
  followUpCategoryFor,
  LIFECYCLE_FIELD_CATALOGUE,
  parseLifecycleNote,
  planLifecycleNotePatch,
  renewalRetentionDenial,
  renewalRetentionEnabled,
  renewalRetentionExecDrilldowns,
} from './renewal-retention-contracts';
import { CUSTOMER_HEALTH_DEFINITION_VERSION } from './control-center-customer-success';

const NOW = new Date('2026-12-14T12:00:00.000Z');

describe('OPS-03 renewal-retention-contracts', () => {
  it('flag is OFF by default', () => {
    expect(renewalRetentionEnabled({})).toBe(false);
    expect(renewalRetentionDenial({})?.key).toBe('CONTROL_CENTER_RENEWAL_RETENTION_ENABLED');
    expect(renewalRetentionEnabled({ CONTROL_CENTER_RENEWAL_RETENTION_ENABLED: 'true' })).toBe(true);
  });

  it('billing lifecycle never invents renewal/trial dates from UNAVAILABLE projections', () => {
    const p = unavailableSubscriptionProjection('CLINIC', NOW);
    const b = billingLifecycleFromProjection(p);
    expect(b.renewalAt.value).toBeNull();
    expect(b.renewalAt.authority).toBe('UNAVAILABLE');
    expect(b.trialEndsAt.authority).toBe('UNAVAILABLE');
    expect(b.subscriptionStatus.authority).toBe('UNAVAILABLE');
    expect(b.gracePeriodEndsAt.authority).toBe('UNAVAILABLE');
    expect(b.paymentFailureAt.authority).toBe('UNAVAILABLE');
    expect(b.contractedRecurringMinor.value).toBeNull();
  });

  it('FINAL-022: authoritative product billing-projection fills renewalAt / status (never invents)', () => {
    const p = {
      ...unavailableSubscriptionProjection('CLINIC', NOW, { canonicalOrgId: 'org_auth', country: 'EG', currency: 'EGP' }),
      subscriptionId: 'sub_clinic_1',
      subscriptionStatus: 'ACTIVE' as const,
      planVersion: 'PRO:v2',
      contractualTerms: 'PRO/MONTHLY',
      contractedRecurringMinor: 159900,
      billingInterval: 'MONTHLY' as const,
      effectiveAt: '2026-12-01T00:00:00.000Z',
      trialEndsAt: null,
      renewalAt: '2027-01-01T00:00:00.000Z',
      cancelExpandContract: { cancelAtPeriodEnd: false, expansionMinor: null, contractionMinor: null },
      revenueKind: 'contracted_authoritative' as const,
      authority: 'authoritative' as const,
      sourceFreshness: 'request_time' as const,
      reasonCode: null,
      limitation: 'Clinic Subscription × PlanPrice (FINAL-017 partner read)',
    };
    const b = billingLifecycleFromProjection(p);
    expect(b.renewalAt).toEqual(
      expect.objectContaining({ value: '2027-01-01T00:00:00.000Z', authority: 'BILLING_AUTHORITATIVE' }),
    );
    expect(b.subscriptionStatus).toEqual(
      expect.objectContaining({ value: 'ACTIVE', authority: 'BILLING_AUTHORITATIVE' }),
    );
    expect(b.contractedRecurringMinor).toEqual(
      expect.objectContaining({ value: 159900, authority: 'BILLING_AUTHORITATIVE' }),
    );
    // Grace / payment failure still unavailable until product exposes them — never invent.
    expect(b.gracePeriodEndsAt.authority).toBe('UNAVAILABLE');
    expect(b.gracePeriodEndsAt.value).toBeNull();

    const snap = assembleOrgLifecycleSnapshot({
      orgRef: 'org_auth',
      market: 'EG',
      name: 'Auth Clinic',
      nameAr: null,
      ownerSub: null,
      health: 'GREEN',
      csDates: { renewalDueAt: '2026-12-20T00:00:00.000Z', trialEndsAt: null },
      billingProjection: p,
      asOf: NOW,
    });
    expect(snap.billing.renewalAt.authority).toBe('BILLING_AUTHORITATIVE');
    expect(snap.csDates.renewalDueAt.authority).toBe('CS_RECORDED');
    expect(snap.guards.distinguishCsNotesFromBillingState).toBe(true);
  });

  it('org snapshot distinguishes CS_RECORDED dates from billing UNAVAILABLE', () => {
    const snap = assembleOrgLifecycleSnapshot({
      orgRef: 'org_a',
      market: 'EG',
      name: 'Alpha',
      nameAr: null,
      ownerSub: 'cs-1',
      health: 'AMBER',
      csDates: { renewalDueAt: '2027-01-01T00:00:00.000Z', trialEndsAt: null },
      asOf: NOW,
    });
    expect(snap.csDates.renewalDueAt.authority).toBe('CS_RECORDED');
    expect(snap.csDates.renewalDueAt.value).toBe('2027-01-01T00:00:00.000Z');
    expect(snap.csDates.daysToRenewal).toBeGreaterThanOrEqual(17);
    expect(snap.csDates.daysToRenewal).toBeLessThanOrEqual(18);
    expect(snap.billing.renewalAt.authority).toBe('UNAVAILABLE');
    expect(snap.billing.renewalAt.value).toBeNull();
    expect(snap.guards.neverInventSubscriptionDates).toBe(true);
    expect(snap.guards.distinguishCsNotesFromBillingState).toBe(true);
    expect(snap.unavailableProductFields.some((u) => u.field === 'gracePeriodEndsAt' && u.value === null)).toBe(true);
    expect(snap.unavailableProductFields.some((u) => u.field === 'churnReason')).toBe(true);
  });

  it('calendar uses only CS-recorded dates within horizon', () => {
    const cal = buildRenewalCalendar(
      [
        {
          orgRef: 'a',
          name: 'A',
          market: 'EG',
          ownerSub: null,
          health: 'RED',
          renewalDueAt: '2026-12-20T00:00:00.000Z',
          trialEndsAt: '2027-06-01T00:00:00.000Z',
        },
        {
          orgRef: 'b',
          name: 'B',
          market: 'EG',
          ownerSub: null,
          health: 'GREEN',
          renewalDueAt: null,
          trialEndsAt: '2026-12-18T00:00:00.000Z',
        },
      ],
      NOW,
      90,
    );
    expect(cal.every((c) => c.authority === 'CS_RECORDED')).toBe(true);
    expect(cal.map((c) => c.kind).sort()).toEqual(['RENEWAL', 'TRIAL_END']);
    expect(cal.find((c) => c.orgRef === 'a' && c.kind === 'TRIAL_END')).toBeUndefined();
  });

  it('overview summary labels CS counts vs UNAVAILABLE billing metrics (null, not 0%)', () => {
    const overview = assembleRenewalRetentionOverview({
      rows: [
        {
          orgRef: 'a',
          name: 'A',
          nameAr: null,
          product: 'CLINIC',
          market: 'EG',
          ownerSub: null,
          health: 'AMBER',
          healthScore: null,
          healthAggregateStatus: 'UNKNOWN',
          healthOverridden: false,
          healthOverride: null,
          healthDefinitionVersion: CUSTOMER_HEALTH_DEFINITION_VERSION,
          healthDimensions: [],
          indicators: {} as never,
          onboardingPct: null,
          milestonesReached: 0,
          milestonesTotal: 0,
          bookingsInWindow: 0,
          renewalDueAt: '2026-12-20T00:00:00.000Z',
          daysToRenewal: 6,
          trialEndsAt: null,
          daysToTrialEnd: null,
          openTasks: 0,
          openEscalations: 0,
          overdue: 0,
        },
      ],
      noteCounts: { retentionOffersOpen: 2, churnReasonsOpen: 1 },
      asOf: NOW,
    });
    expect(overview.summary.upcomingRenewalsCs).toBe(1);
    expect(overview.summary.upcomingRenewalsBilling).toBeNull();
    expect(overview.summary.trialConversionRate).toBeNull();
    expect(overview.summary.paymentFailures).toBeNull();
    expect(overview.summaryAuthority.upcomingRenewalsBilling).toBe('UNAVAILABLE');
    expect(overview.summaryAuthority.upcomingRenewalsCs).toBe('CS_RECORDED');
    expect(LIFECYCLE_FIELD_CATALOGUE.length).toBeGreaterThanOrEqual(10);
  });

  it('parseLifecycleNote requires reason for churn/cancel/downgrade', () => {
    expect(parseLifecycleNote({ kind: 'CHURN_REASON', title: 'Left for price' })).toEqual(
      expect.objectContaining({ code: 'REASON_REQUIRED' }),
    );
    expect(parseLifecycleNote({ kind: 'CHURN_REASON', title: 'Left for price', reasonCode: 'PRICE' })).toEqual(
      expect.objectContaining({ kind: 'CHURN_REASON', reasonCode: 'PRICE', status: 'OPEN' }),
    );
    expect(parseLifecycleNote({ kind: 'RETENTION_OFFER', title: '10% for 3 months' })).toEqual(
      expect.objectContaining({ kind: 'RETENTION_OFFER' }),
    );
  });

  it('planLifecycleNotePatch enforces revision', () => {
    expect(planLifecycleNotePatch({ revision: 2, status: 'OPEN' }, { revision: 1, status: 'APPROVED' })).toEqual(
      expect.objectContaining({ code: 'REVISION_CONFLICT', status: 409 }),
    );
    expect(planLifecycleNotePatch({ revision: 2, status: 'OPEN' }, { revision: 2, status: 'APPROVED' })).toEqual({
      patch: { status: 'APPROVED' },
    });
  });

  it('follow-up categories map to CS task categories', () => {
    expect(followUpCategoryFor('RETENTION_OFFER')).toBe('RENEWAL');
    expect(followUpCategoryFor('TRIAL_CONVERSION_NOTE')).toBe('TRIAL');
    expect(followUpCategoryFor('PAYMENT_FAILURE_FOLLOWUP')).toBe('SUPPORT');
  });

  it('reports keep product churn/conversion UNAVAILABLE', () => {
    const overview = assembleRenewalRetentionOverview({ rows: [], asOf: NOW });
    const churn = buildRrReport('churn', { overview, notes: [] });
    expect(churn).toEqual(
      expect.objectContaining({
        productChurnEvents: expect.objectContaining({ value: null, authority: 'UNAVAILABLE' }),
      }),
    );
    const trials = buildRrReport('trials', { overview, notes: [] });
    expect(trials).toEqual(
      expect.objectContaining({
        trialConversion: expect.objectContaining({ value: null, authority: 'UNAVAILABLE' }),
      }),
    );
  });

  it('executive drilldowns include renewals surface', () => {
    expect(renewalRetentionExecDrilldowns().some((d) => d.href === '/control-center/renewals')).toBe(true);
  });
});
