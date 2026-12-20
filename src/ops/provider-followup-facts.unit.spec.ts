import {
  FOLLOWUP_SCHEDULER_REVALIDATE_RESIDUAL,
  buildExecutionProvenance,
  buildSimulationProvenance,
  coerceClientFacts,
  mapOrgSourcesToFollowupFacts,
  mapProspectToFollowupFacts,
  parseFollowupEvalMode,
  revalidateTriggerAgainstFacts,
  stripClientFactsForExecution,
} from './provider-followup-facts';
import type { CsOrgFacts } from './control-center-customer-success';

const baseCs = (over: Partial<CsOrgFacts> = {}): CsOrgFacts => ({
  orgRef: 'org_eg_1',
  market: 'EG',
  product: 'CLINIC',
  name: 'Synthetic Clinic',
  nameAr: null,
  canonicalOrgId: 'canon_1',
  application: null,
  connection: null,
  listings: { live: 0, paused: 0, hasFees: false, hasNextSlot: false },
  bookingsInWindow: 0,
  firstBookingAt: null,
  verticalBookingsInWindow: 0,
  firstVerticalBookingAt: null,
  integrationEventsInWindow: 0,
  firstIntegrationEventAt: null,
  partnerRegistrationActive: null,
  openSignals: [],
  activationScore: null,
  support: { open: 0, high: 0 },
  tasks: { openTasks: 0, openEscalations: 0, highEscalations: 0, overdue: 0 },
  account: null,
  ...over,
});

describe('R11-05 authoritative automation facts', () => {
  it('parses simulation vs execution modes (default execution)', () => {
    expect(parseFollowupEvalMode('simulation')).toBe('simulation');
    expect(parseFollowupEvalMode('SIMULATE')).toBe('simulation');
    expect(parseFollowupEvalMode('execution')).toBe('execution');
    expect(parseFollowupEvalMode(undefined)).toBe('execution');
    expect(parseFollowupEvalMode({ forged: true })).toBe('execution');
  });

  it('strips client facts for execution and coerces simulation facts', () => {
    expect(stripClientFactsForExecution({ paying: true, registrationComplete: false })).toEqual({});
    expect(
      coerceClientFacts({
        paying: true,
        registrationComplete: false,
        lastMeaningfulUsageAt: '2026-01-01T00:00:00Z',
        junk: 'drop',
      }),
    ).toEqual({
      paying: true,
      registrationComplete: false,
      lastMeaningfulUsageAt: '2026-01-01T00:00:00Z',
    });
  });

  it('maps org SoRs without inventing activity or paid status when billing unavailable', () => {
    const { facts, sources } = mapOrgSourcesToFollowupFacts({
      cs: baseCs({
        application: {
          id: 'a1',
          status: 'DRAFT',
          createdAt: '2026-01-01T00:00:00Z',
          lastActivityAt: null,
          mandatoryTotal: 0,
          mandatoryVerified: 0,
          facts: {},
          submittedAt: null,
          activatedAt: null,
        },
      }),
      billing: null,
      billingAvailable: false,
      activity: {
        status: 'UNAVAILABLE',
        reason: 'ACTIVITY_SIGNAL_PORT_UNAVAILABLE',
        orgRef: 'org_eg_1',
        productKey: 'CLINIC',
        evidence: 'BUILT',
      },
    });
    expect(facts.registrationComplete).toBe(false);
    expect(facts.paying).toBe(false);
    expect(facts.activityAvailable).toBe(false);
    expect(facts.lastMeaningfulUsageAt).toBeNull();
    expect(sources).toContain('CUSTOMER_SUCCESS');
    expect(sources).toContain('ACTIVITY_SIGNAL_PORT');
    expect(sources).toContain('UNAVAILABLE');
  });

  it('maps billing PAST_DUE → failedPaymentAt and paying from ACTIVE', () => {
    const { facts, sources } = mapOrgSourcesToFollowupFacts({
      cs: baseCs({
        application: {
          id: 'a1',
          status: 'ACTIVATED',
          createdAt: '2026-01-01T00:00:00Z',
          lastActivityAt: null,
          mandatoryTotal: 1,
          mandatoryVerified: 1,
          facts: {},
          submittedAt: '2026-01-02T00:00:00Z',
          activatedAt: '2026-01-03T00:00:00Z',
        },
        firstBookingAt: '2026-02-01T00:00:00Z',
      }),
      billing: {
        schema: 'kiorly.billing-subscription-projection.v1',
        canonicalOrgId: 'canon_1',
        subscriptionId: 'sub_1',
        subscriptionStatus: 'PAST_DUE',
        product: 'clinic',
        vertical: 'CLINIC',
        country: 'EG',
        currency: 'EGP',
        planVersion: null,
        contractualTerms: null,
        contractedRecurringMinor: 1000,
        billingInterval: 'MONTHLY',
        effectiveAt: '2026-12-01T00:00:00Z',
        trialEndsAt: null,
        renewalAt: '2027-01-01T00:00:00Z',
        discounts: null,
        addOns: null,
        invoiceRefs: null,
        cancelExpandContract: null,
        revenueKind: 'contracted_authoritative',
        authority: 'authoritative',
        sourceFreshness: 'request_time',
        reasonCode: null,
        limitation: '',
        asOf: '2026-12-15T00:00:00Z',
      },
      billingAvailable: true,
      activity: {
        status: 'AVAILABLE',
        signal: {
          schema: 'kiorly.activity-signal.v1',
          orgRef: 'org_eg_1',
          productKey: 'CLINIC',
          lastSuccessfulAuthAt: '2026-12-10T00:00:00Z',
          lastInteractiveSessionAt: '2026-12-10T00:00:00Z',
          lastMeaningfulUsageAt: '2026-11-01T00:00:00Z',
          source: 'SYNTHETIC_FIXTURE',
          freshness: 'LIVE',
          coverage: 'NEVER_USED',
          detail: 'fixture',
          eventKinds: [],
        },
      },
    });
    expect(facts.registrationComplete).toBe(true);
    expect(facts.paying).toBe(true);
    expect(facts.failedPaymentAt).toBe('2026-12-15T00:00:00Z');
    expect(facts.firstUsageAt).toBe('2026-02-01T00:00:00Z');
    expect(facts.activityAvailable).toBe(true);
    expect(facts.lastMeaningfulUsageAt).toBe('2026-11-01T00:00:00Z');
    expect(sources).toContain('BILLING_SUBSCRIPTION_PROJECTION');
    expect(sources).toContain('PRODUCT_ADOPTION_PROJECTION');
  });

  it('maps prospect CRM SoR for demo / stale triggers', () => {
    const { facts, sources } = mapProspectToFollowupFacts({
      prospect: {
        id: 'kx_gpp_1',
        market: 'EG',
        stage: 'DEMO_SCHEDULED',
        demoAt: '2026-12-01T00:00:00Z',
        updatedAt: '2026-11-01T00:00:00Z',
        registrationState: 'UNREGISTERED',
      },
    });
    expect(facts.demoAt).toBe('2026-12-01T00:00:00Z');
    expect(facts.demoCompleted).toBe(false);
    expect(facts.prospectStage).toBe('DEMO_SCHEDULED');
    expect(sources).toEqual(['GROWTH_PROVIDER_PROSPECT']);
  });

  it('builds provenance with simulation vs execution markers and scheduler residual', () => {
    const sim = buildSimulationProvenance({ targetRef: 'o1', targetKind: 'ORG', targetMarket: 'EG' });
    expect(sim.mode).toBe('simulation');
    expect(sim.basis).toBe('CLIENT_SYNTHETIC');
    expect(sim.clientFactsIgnored).toBe(false);
    expect(sim.schedulerResidual).toBe(FOLLOWUP_SCHEDULER_REVALIDATE_RESIDUAL);

    const exe = buildExecutionProvenance({
      targetRef: 'o1',
      targetKind: 'ORG',
      targetMarket: 'EG',
      sources: ['CUSTOMER_SUCCESS', 'ACTIVITY_SIGNAL_PORT'],
    });
    expect(exe.mode).toBe('execution');
    expect(exe.basis).toBe('AUTHORITATIVE_SOR');
    expect(exe.clientFactsIgnored).toBe(true);
    expect(exe.ruleRevisionChecked).toBe(true);
  });

  it('revalidates trigger against facts (stale → fail)', () => {
    const now = new Date('2026-12-15T00:00:00Z');
    expect(
      revalidateTriggerAgainstFacts('REGISTRATION_INCOMPLETE', { registrationComplete: false }, {}, now).ok,
    ).toBe(true);
    expect(
      revalidateTriggerAgainstFacts('REGISTRATION_INCOMPLETE', { registrationComplete: true }, {}, now).ok,
    ).toBe(false);
    expect(
      revalidateTriggerAgainstFacts(
        'PAYING_INACTIVE',
        { paying: true, activityAvailable: false },
        { inactiveDays: 21 },
        now,
      ).ok,
    ).toBe(false);
  });
});
