import {
  PROV_ENABLE_ENV,
  PROV_EXPORT_COLUMNS,
  PROV_STATUS_DIMENSIONS,
  PROV_SUBSCRIPTION_STATUSES,
  PROV_TABS,
  activityOf,
  allowedProvTabs,
  assertProvBulkAction,
  assertProvExportColumns,
  commercialReadinessOf,
  filterProvRows,
  paginateProvRows,
  parseProvListQuery,
  provCapabilities,
  provExportRowOf,
  provider360Denial,
  provider360Enabled,
  registryRowOf,
  statusDimensionsOf,
  subscriptionStatusOf,
  provHealthScore,
} from './control-center-provider-360';
import type { CsOrgFacts } from './control-center-customer-success';
import { CS_THRESHOLDS } from './control-center-customer-success';

const NOW = new Date('2027-06-01T00:00:00Z');
const DAY = 86_400_000;
const ago = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();

const facts = (o: Partial<CsOrgFacts> = {}): CsOrgFacts => ({
  orgRef: 'org-1',
  market: 'EG',
  product: 'DENTAL',
  name: 'Smile Dental',
  nameAr: 'عيادة الابتسامة',
  canonicalOrgId: null,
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
  ...o,
});

describe('PROV Provider 360 (pure)', () => {
  it('PROV-AT01: is OFF by default; denial names the env key', () => {
    expect(provider360Enabled({})).toBe(false);
    expect(provider360Enabled({ [PROV_ENABLE_ENV]: 'yes' })).toBe(false);
    for (const v of ['true', '1', 'on', ' TRUE ']) expect(provider360Enabled({ [PROV_ENABLE_ENV]: v })).toBe(true);
    expect(provider360Denial({})).toEqual(expect.objectContaining({ code: 'FEATURE_DISABLED', key: PROV_ENABLE_ENV, scope: 'env' }));
    expect(provider360Denial({ [PROV_ENABLE_ENV]: 'true' })).toBeNull();
  });

  it('PROV-AT02: capabilities split CRM / commercial / compliance / bulk; marketplace seats get nothing', () => {
    expect(provCapabilities(['kiorly_sales']).crm).toBe(true);
    expect(provCapabilities(['kiorly_sales']).commercial).toBe(false);
    expect(provCapabilities(['kiorly_finance']).commercial).toBe(true);
    expect(provCapabilities(['kiorly_finance']).crm).toBe(false);
    expect(provCapabilities(['kiorly_legal']).compliance).toBe(true);
    expect(provCapabilities(['kiorly_ops']).bulk).toBe(false);
    expect(provCapabilities(['kiorly_admin']).bulk).toBe(true);
    for (const r of ['marketplace_super_admin', 'support', 'ops_admin', 'finance']) {
      expect(Object.values(provCapabilities([r])).some(Boolean)).toBe(false);
    }
  });

  it('PROV-AT03: ACTIVITY_UNKNOWN when login and meaningful-usage sources are unavailable', () => {
    const a = activityOf(facts(), { loginSourceAvailable: false }, NOW);
    expect(a.lastLogin.status).toBe('ACTIVITY_UNKNOWN');
    expect(a.lastLogin.sourceDetail).toBe('LOGIN_SOURCE_UNAVAILABLE');
    expect(a.lastLogin.coverage).toBe('UNKNOWN');
    expect(a.lastMeaningfulUsage.status).toBe('ACTIVITY_UNKNOWN');
    expect(a.activityStatus).toBe('ACTIVITY_UNKNOWN');
    expect(a.signalSource).toBe('UNAVAILABLE');
  });

  it('PROV-AT03b: refresh/health/poll/M2M never become lastMeaningfulUsage', () => {
    const a = activityOf(
      facts(),
      {
        loginSourceAvailable: true,
        lastLoginAt: ago(1),
        // Injected via signal path — must be filtered out of meaningful usage.
        signalMeaningfulUsageAt: null,
        coverage: 'NEVER_USED',
        signalSource: 'SYNTHETIC_FIXTURE',
        detail: 'fixture',
        eventKinds: ['TOKEN_REFRESH', 'HEALTH_CHECK', 'POLL', 'M2M'],
      },
      NOW,
    );
    expect(a.lastLogin.status).toBe('KNOWN');
    expect(a.lastMeaningfulUsage.at).toBeNull();
    expect(a.lastMeaningfulUsage.coverage).toBe('NEVER_USED');
    // Login alone → STALE at best (never ACTIVE without meaningful usage).
    expect(a.activityStatus).toBe('STALE');
  });

  it('PROV-AT04: separates lastLogin from lastMeaningfulUsage; never invents login', () => {
    const a = activityOf(
      facts({ application: {
        id: 'pap_1', status: 'AWAITING_DOCUMENTS', createdAt: ago(5), lastActivityAt: ago(1),
        mandatoryTotal: 2, mandatoryVerified: 1, facts: {}, submittedAt: ago(5), activatedAt: null,
      } }),
      { loginSourceAvailable: false },
      NOW,
    );
    expect(a.lastLogin.at).toBeNull();
    expect(a.lastLogin.status).toBe('ACTIVITY_UNKNOWN');
    expect(a.lastMeaningfulUsage.status).toBe('KNOWN');
    expect(a.lastMeaningfulUsage.at).toBe(ago(1));
    expect(a.lastMeaningfulUsage.eventKinds).toContain('APPLICATION_ACTIVITY');
    expect(a.activityStatus).toBe('ACTIVE');
  });

  it('PROV-AT05: independent status dimensions cover readiness + subscription axes', () => {
    expect(PROV_STATUS_DIMENSIONS).toEqual([
      'acquisition', 'onboarding', 'commercialReadiness', 'subscription', 'activity', 'marketplace', 'compliance',
    ]);
    expect(PROV_SUBSCRIPTION_STATUSES).toEqual(expect.arrayContaining([
      'NEVER_SUBSCRIBED', 'FREE', 'ACTIVE_TRIAL', 'EXPIRED_TRIAL', 'ACTIVE_PAID',
      'PENDING_ACTIVATION', 'PENDING_PAYMENT', 'PAST_DUE', 'GRACE', 'SUSPENDED',
      'CANCEL_SCHEDULED', 'CANCELLED', 'EXPIRED', 'CHURNED', 'REACTIVATED',
      'PREVIOUSLY_SUBSCRIBED', 'UNKNOWN',
    ]));
    const f = facts({
      connection: {
        id: 'pc_1', kind: 'DENTAL', status: 'LIVE', approvedAt: ago(60), liveAt: ago(60),
        stepsDone: 3, stepsTotal: 4, registrationId: null, readinessSteps: [], readinessCounts: {},
        handshakeStatus: null, credentialsStatus: null,
      },
      listings: { live: 1, paused: 0, hasFees: true, hasNextSlot: true },
      activationScore: 100,
      openSignals: [],
    });
    const act = activityOf(f, { loginSourceAvailable: false }, NOW);
    const dims = statusDimensionsOf(f, act, NOW, { available: false });
    expect(dims.acquisition).toBe('WON');
    expect(dims.marketplace).toBe('LIVE');
    expect(dims.compliance).toBe('CLEAR');
    expect(dims.commercialReadiness).toBe('NOT_READY');
    expect(dims.commercial).toBe('NOT_READY');
    expect(dims.subscription).toBe('UNKNOWN');
  });

  it('R10-01: READY commercial readiness never invents ACTIVE_PAID; missing billing ⇒ UNKNOWN', () => {
    const readyApp = facts({
      application: {
        id: 'pap', status: 'ACTIVATED', createdAt: ago(10), lastActivityAt: ago(1),
        mandatoryTotal: 1, mandatoryVerified: 1,
        facts: { subscriptionReady: true, payReady: true },
        submittedAt: ago(10), activatedAt: ago(5),
      },
    });
    expect(commercialReadinessOf(readyApp)).toBe('READY');
    const rowUnknown = registryRowOf(readyApp, { billing: { available: false } }, NOW);
    expect(rowUnknown.statuses.commercialReadiness).toBe('READY');
    expect(rowUnknown.subscriptionStatus).toBe('UNKNOWN');
    expect(rowUnknown.statuses.subscription).toBe('UNKNOWN');

    expect(subscriptionStatusOf({ available: false })).toBe('UNKNOWN');
    // Successful door + no org row is incomplete evidence until completeness is proven.
    expect(subscriptionStatusOf({ available: true, projection: null, orgAbsentFromSnapshot: true })).toBe('UNKNOWN');
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      snapshotCompletenessProven: false,
    })).toBe('UNKNOWN');
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      snapshotCompletenessProven: true,
    })).toBe('NEVER_SUBSCRIBED');
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      concurrentConflict: true,
    })).toBe('UNKNOWN');
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      previouslySubscribed: true,
    })).toBe('PREVIOUSLY_SUBSCRIBED');
    expect(subscriptionStatusOf({
      available: true,
      projection: null,
      orgAbsentFromSnapshot: true,
      previouslySubscribed: true,
      snapshotCompletenessProven: true,
    })).toBe('PREVIOUSLY_SUBSCRIBED');
    expect(subscriptionStatusOf({
      available: true,
      projection: { subscriptionStatus: 'ACTIVE', contractedRecurringMinor: 15_000 },
    })).toBe('ACTIVE_PAID');
    expect(subscriptionStatusOf({
      available: true,
      projection: { subscriptionStatus: 'ACTIVE', contractedRecurringMinor: 0 },
    })).toBe('FREE');
    expect(subscriptionStatusOf({
      available: true,
      projection: { subscriptionStatus: 'ACTIVE', contractedRecurringMinor: null },
    })).toBe('UNKNOWN');
    expect(subscriptionStatusOf({
      available: true,
      projection: { subscriptionStatus: 'TRIALING', trialEndsAt: ago(-1) },
      now: NOW,
    })).toBe('ACTIVE_TRIAL');
    expect(subscriptionStatusOf({
      available: true,
      projection: { subscriptionStatus: 'TRIALING', trialEndsAt: ago(2) },
      now: NOW,
    })).toBe('EXPIRED_TRIAL');
    expect(subscriptionStatusOf({
      available: true,
      projection: {
        subscriptionStatus: 'ACTIVE',
        contractedRecurringMinor: 9000,
        cancelExpandContract: { cancelAtPeriodEnd: true },
      },
    })).toBe('CANCEL_SCHEDULED');
    expect(subscriptionStatusOf({ available: true, projection: { subscriptionStatus: 'UNAVAILABLE' } })).toBe('UNKNOWN');

    // Dental SoR path: readable ACTIVE row with null amount stays UNKNOWN money-wise (no invented Egypt prices).
    const dental = registryRowOf(
      facts({ product: 'DENTAL', connection: {
        id: 'pc_d', kind: 'DENTAL', status: 'LIVE', approvedAt: ago(10), liveAt: ago(10),
        stepsDone: 1, stepsTotal: 1, registrationId: null, readinessSteps: [], readinessCounts: {},
        handshakeStatus: null, credentialsStatus: null,
      } }),
      {
        billing: {
          available: true,
          projection: {
            subscriptionStatus: 'ACTIVE',
            contractedRecurringMinor: null,
            reasonCode: 'NO_ACTIVE_PRICE',
          },
        },
      },
      NOW,
    );
    expect(dental.statuses.commercialReadiness).toBe('NOT_READY');
    expect(dental.subscriptionStatus).toBe('UNKNOWN');
  });

  it('PROV-AT06: health score is OB-36 activation score only — null when unevaluated (never invent)', () => {
    expect(provHealthScore(facts()).score).toBeNull();
    expect(provHealthScore(facts({ activationScore: 72 })).score).toBe(72);
    expect(provHealthScore(facts({ activationScore: 72 })).formula).toContain('100');
  });

  it('PROV-AT07: server-side filter + pagination (never browser-only)', () => {
    const rows = [
      registryRowOf(facts({ orgRef: 'a', market: 'EG', activationScore: 40, openSignals: ['X'] }), {}, NOW),
      registryRowOf(facts({
        orgRef: 'b', market: 'SA', product: 'LAB',
        connection: {
          id: 'pc', kind: 'LAB', status: 'LIVE', approvedAt: ago(10), liveAt: ago(2),
          stepsDone: 1, stepsTotal: 1, registrationId: null, readinessSteps: [], readinessCounts: {},
          handshakeStatus: null, credentialsStatus: null,
        },
        activationScore: 100,
      }), {}, NOW),
    ];
    const filtered = filterProvRows(rows, { market: 'EG', activity: 'ACTIVITY_UNKNOWN' }, 'me');
    expect(filtered.map((r) => r.orgRef)).toEqual(['a']);
    const page = paginateProvRows(rows, 1, 1);
    expect(page.items).toHaveLength(1);
    expect(page.total).toBe(2);
    expect(page.totalPages).toBe(2);
    const q = parseProvListQuery({ page: '2', pageSize: '25', activity: 'stale', cursor: 'org-a' });
    expect(q).toEqual(expect.objectContaining({ page: 2, pageSize: 25, activity: 'STALE', cursor: 'org-a' }));
  });

  it('PROV-AT08: permission-gated tabs; sales gets acquisition, not commercial', () => {
    expect(allowedProvTabs(['kiorly_sales'])).toEqual(expect.arrayContaining(['overview', 'acquisition', 'activity']));
    expect(allowedProvTabs(['kiorly_sales'])).not.toContain('commercial');
    expect(allowedProvTabs(['kiorly_finance'])).toContain('commercial');
    expect(allowedProvTabs(['kiorly_finance'])).not.toContain('acquisition');
    expect(allowedProvTabs(['marketplace_super_admin'])).toEqual([]);
    expect(PROV_TABS).toContain('compliance');
    expect(allowedProvTabs(['kiorly_sales'])).toContain('migration');
    expect(PROV_TABS).toContain('migration');
  });

  it('PROV-AT09: bulk actions forbid financial verbs; only governed allow-list', () => {
    expect(assertProvBulkAction('ASSIGN_OWNER')).toBe('ASSIGN_OWNER');
    expect(assertProvBulkAction('EXPORT_SELECTION')).toBe('EXPORT_SELECTION');
    expect(() => assertProvBulkAction('REFUND')).toThrow();
    expect(() => assertProvBulkAction('AUTO_PAYOUT')).toThrow();
    expect(() => assertProvBulkAction('DELETE_ALL')).toThrow();
  });

  it('PROV-AT09b R10-06: export columns deny contact/financial/clinical; no contact fields in projection', () => {
    expect(assertProvExportColumns(null)).toEqual([...PROV_EXPORT_COLUMNS]);
    expect(() => assertProvExportColumns(['orgRef', 'phone'])).toThrow();
    expect(() => assertProvExportColumns(['amountMinor'])).toThrow();
    expect(() => assertProvExportColumns(['diagnosis'])).toThrow();
    const row = provExportRowOf(registryRowOf(facts({ orgRef: 'x', activationScore: 80 }), {}, NOW));
    expect(Object.keys(row).sort()).toEqual([...PROV_EXPORT_COLUMNS].sort());
    expect(row).not.toHaveProperty('name');
    expect(row).not.toHaveProperty('nameAr');
    expect(row).not.toHaveProperty('canonicalOrgId');
  });

  it('R11-10: activity buckets follow activity-policy thresholds, not hardcoded CS stale×4', () => {
    const tight = { activeDays: 3, atRiskDays: 10, inactiveDays: 20 };
    const recent = activityOf(
      facts({
        application: {
          id: 'pap', status: 'ACTIVATED', createdAt: ago(40), lastActivityAt: ago(5),
          mandatoryTotal: 1, mandatoryVerified: 1, facts: {}, submittedAt: ago(40), activatedAt: ago(30),
        },
      }),
      { loginSourceAvailable: false },
      NOW,
      tight,
    );
    expect(recent.activityStatus).toBe('STALE');
    expect(recent.staleAfterDays).toBe(3);
  });

  it('PROV-AT10: stale meaningful usage maps to STALE / INACTIVE using CS thresholds', () => {
    const stale = activityOf(
      facts({
        application: {
          id: 'pap', status: 'ACTIVATED', createdAt: ago(40), lastActivityAt: ago(CS_THRESHOLDS.staleActivityDays + 2),
          mandatoryTotal: 1, mandatoryVerified: 1, facts: { subscriptionReady: true }, submittedAt: ago(40), activatedAt: ago(30),
        },
      }),
      { loginSourceAvailable: false },
      NOW,
    );
    expect(stale.activityStatus).toBe('STALE');
    const inactive = activityOf(
      facts({
        application: {
          id: 'pap', status: 'ACTIVATED', createdAt: ago(100), lastActivityAt: ago(CS_THRESHOLDS.staleActivityDays * 5),
          mandatoryTotal: 1, mandatoryVerified: 1, facts: {}, submittedAt: ago(100), activatedAt: ago(90),
        },
      }),
      { loginSourceAvailable: false },
      NOW,
    );
    expect(inactive.activityStatus).toBe('INACTIVE');
  });
});
