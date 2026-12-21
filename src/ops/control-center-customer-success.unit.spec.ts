import {
  CS_ENABLE_ENV, CS_THRESHOLDS, ESCALATION_SLA_HOURS, INDICATOR_CATALOGUE, INDICATOR_KEYS,
  buildReport, canTransition, csCapabilities, customerSuccessDenial, customerSuccessEnabled, filterRows, indicatorsFor, isOverdue,
  milestonesFor, onboardingProgress, orgRow, overallHealth, parseAccountPatch, parseNewTask, planTaskPatch, portfolioSummary, renewalsOf, sortRows, taskCounters, toCsv,
  type CsOrgFacts, type Indicator,
} from './control-center-customer-success';

const NOW = new Date('2027-06-01T00:00:00Z');
const DAY = 86_400_000;
const ago = (d: number) => new Date(NOW.getTime() - d * DAY).toISOString();
const ahead = (d: number) => new Date(NOW.getTime() + d * DAY).toISOString();

const facts = (o: Partial<CsOrgFacts> = {}): CsOrgFacts => ({
  orgRef: 'org-1', market: 'EG', product: 'DENTAL', name: 'Smile Dental', nameAr: 'عيادة الابتسامة', canonicalOrgId: null,
  application: null, connection: null, listings: { live: 0, paused: 0, hasFees: false, hasNextSlot: false },
  bookingsInWindow: 0, firstBookingAt: null, verticalBookingsInWindow: 0, firstVerticalBookingAt: null,
  integrationEventsInWindow: 0, firstIntegrationEventAt: null, partnerRegistrationActive: null,
  openSignals: [], activationScore: null,
  support: { open: 0, high: 0 }, tasks: { openTasks: 0, openEscalations: 0, highEscalations: 0, overdue: 0 }, account: null, ...o,
});
const app = (o: Partial<NonNullable<CsOrgFacts['application']>> = {}): NonNullable<CsOrgFacts['application']> => ({
  id: 'pap_1', status: 'AWAITING_DOCUMENTS', createdAt: ago(5), lastActivityAt: ago(1), mandatoryTotal: 4, mandatoryVerified: 2, facts: {}, submittedAt: ago(5), activatedAt: null, ...o,
});
const conn = (o: Partial<NonNullable<CsOrgFacts['connection']>> = {}): NonNullable<CsOrgFacts['connection']> => ({
  id: 'pc_1', kind: 'DENTAL', status: 'LIVE', approvedAt: ago(60), liveAt: ago(60), stepsDone: 3, stepsTotal: 4,
  registrationId: null, readinessSteps: [{ key: 'a', status: 'done' }, { key: 'b', status: 'done' }, { key: 'c', status: 'done' }, { key: 'd', status: 'todo' }],
  readinessCounts: {}, handshakeStatus: null, credentialsStatus: null, ...o,
});
const status = (f: CsOrgFacts, key: Indicator['key']) => indicatorsFor(f, NOW).find((i) => i.key === key)!.status;

describe('CC-ENT-CS customer success center (pure)', () => {
  it('is OFF by default: only an explicit true / 1 / on enables it, and the denial names the env key', () => {
    expect(customerSuccessEnabled({})).toBe(false);
    expect(customerSuccessEnabled({ [CS_ENABLE_ENV]: 'yes' })).toBe(false);
    for (const v of ['true', '1', 'on', ' TRUE ']) expect(customerSuccessEnabled({ [CS_ENABLE_ENV]: v })).toBe(true);
    expect(customerSuccessDenial({})).toEqual(expect.objectContaining({ code: 'FEATURE_DISABLED', key: CS_ENABLE_ENV, scope: 'env' }));
    expect(customerSuccessDenial({ [CS_ENABLE_ENV]: 'true' })).toBeNull();
  });

  it('capabilities: sales reads only, support works tasks, ops gets reports, admin seats manage accounts and export; marketplace seats get nothing', () => {
    expect(csCapabilities(['kiorly_sales'])).toEqual({ read: true, writeTasks: false, manageAccounts: false, reports: false, exportCsv: false });
    expect(csCapabilities(['kiorly_support'])).toEqual({ read: true, writeTasks: true, manageAccounts: false, reports: false, exportCsv: false });
    expect(csCapabilities(['kiorly_ops'])).toEqual({ read: true, writeTasks: true, manageAccounts: false, reports: true, exportCsv: false });
    for (const r of ['kiorly_admin', 'business_super_admin', 'platform_owner']) expect(csCapabilities([r])).toEqual({ read: true, writeTasks: true, manageAccounts: true, reports: true, exportCsv: true });
    for (const r of ['marketplace_super_admin', 'support', 'ops_admin', 'finance']) expect(Object.values(csCapabilities([r])).some(Boolean)).toBe(false);
  });

  it('every indicator is documented with a source, a formula and thresholds; indicators carry the same source and formula', () => {
    expect(INDICATOR_CATALOGUE.map((c) => c.key)).toEqual([...INDICATOR_KEYS]);
    for (const c of INDICATOR_CATALOGUE) { expect(c.source.length).toBeGreaterThan(5); expect(c.formula.length).toBeGreaterThan(5); expect(c.thresholds.length).toBeGreaterThan(5); }
    const ind = indicatorsFor(facts({ application: app() }), NOW);
    expect(ind.map((i) => i.key)).toEqual([...INDICATOR_KEYS]);
    for (const i of ind) expect(INDICATOR_CATALOGUE.find((c) => c.key === i.key)).toEqual(expect.objectContaining({ source: i.source, formula: i.formula }));
  });

  it('is deterministic: the same facts and clock give the same indicators', () => {
    const f = facts({ application: app(), connection: conn(), bookingsInWindow: 2, account: { ownerSub: 's1', renewalDueAt: ahead(40), trialEndsAt: null, revision: 1 } });
    expect(indicatorsFor(f, NOW)).toEqual(indicatorsFor(structuredClone(f), new Date(NOW)));
  });

  it('onboarding progress: floored percent of verified mandatory tasks; RED when silent beyond staleActivityDays or terminal; GREEN once ACTIVATED', () => {
    expect(onboardingProgress(facts({ application: app({ mandatoryTotal: 3, mandatoryVerified: 2 }) }), NOW)).toEqual(expect.objectContaining({ pct: 66, daysSinceActivity: 1 }));
    expect(status(facts({ application: app() }), 'onboarding_progress')).toBe('AMBER');
    expect(status(facts({ application: app({ lastActivityAt: ago(CS_THRESHOLDS.staleActivityDays + 1) }) }), 'onboarding_progress')).toBe('RED');
    expect(status(facts({ application: app({ lastActivityAt: ago(CS_THRESHOLDS.staleActivityDays) }) }), 'onboarding_progress')).toBe('AMBER');
    expect(status(facts({ application: app({ status: 'SUSPENDED' }) }), 'onboarding_progress')).toBe('RED');
    expect(status(facts({ application: app({ status: 'ACTIVATED', mandatoryVerified: 4 }) }), 'onboarding_progress')).toBe('GREEN');
    expect(status(facts(), 'onboarding_progress')).toBe('NOT_APPLICABLE');
  });

  it('milestones: OPS-02 vertical-specific set when product is known; legacy application set when product is unknown', () => {
    const dental = milestonesFor(facts({ connection: conn(), firstVerticalBookingAt: ago(3), product: 'DENTAL' }));
    expect(dental.filter((m) => m.applicable).map((m) => m.key)).toEqual([
      'CREDENTIALS_REGISTERED', 'SERVICES_READY', 'PRODUCT_LIVE', 'FIRST_DENTAL_BOOKING',
    ]);
    expect(dental.find((m) => m.key === 'FIRST_DENTAL_BOOKING')?.reached).toBe(true);
    expect(dental.some((m) => m.key === 'FIRST_MARKETPLACE_BOOKING')).toBe(false);
    const legacy = milestonesFor(facts({
      product: null,
      application: app({ status: 'ACTIVATED', mandatoryVerified: 4, activatedAt: ago(2), facts: { agreementsSigned: true, workspaceProvisioned: true, subscriptionReady: true } }),
    }));
    expect(legacy.filter((m) => m.applicable).length).toBe(6);
    expect(legacy.every((m) => !m.applicable || m.reached)).toBe(true);
    expect(legacy.find((m) => m.key === 'ACTIVATED')!.at).toBe(ago(2));
    expect(status(facts({ product: null, application: app({ createdAt: ago(CS_THRESHOLDS.onboardingStallDays + 1) }) }), 'activation_milestones')).toBe('RED');
    expect(status(facts({ product: null, application: app() }), 'activation_milestones')).toBe('AMBER');
    expect(status(facts({ product: null }), 'activation_milestones')).toBe('UNKNOWN');
  });

  it('setup signals reuse the OB-36 score: UNKNOWN until evaluated, RED below the threshold', () => {
    expect(status(facts(), 'setup_signals')).toBe('UNKNOWN');
    expect(status(facts({ activationScore: 100 }), 'setup_signals')).toBe('GREEN');
    expect(status(facts({ activationScore: CS_THRESHOLDS.activationScoreRedBelow }), 'setup_signals')).toBe('AMBER');
    expect(status(facts({ activationScore: CS_THRESHOLDS.activationScoreRedBelow - 1 }), 'setup_signals')).toBe('RED');
  });

  it('listing status and adoption: LIVE without workflows is RED after the adoption window; Dental uses vertical bookings', () => {
    expect(status(facts({ connection: conn({ status: 'PAUSED', liveAt: null }) }), 'listing_status')).toBe('RED');
    expect(status(facts({ connection: conn({ status: 'IN_REVIEW', liveAt: null }) }), 'listing_status')).toBe('AMBER');
    expect(status(facts({ connection: conn() }), 'adoption_bookings')).toBe('RED');
    expect(status(facts({ connection: conn({ liveAt: ago(5) }) }), 'adoption_bookings')).toBe('AMBER');
    expect(status(facts({ connection: conn(), verticalBookingsInWindow: 1 }), 'adoption_bookings')).toBe('GREEN');
    expect(status(facts({ connection: conn({ status: 'IN_REVIEW' }) }), 'adoption_bookings')).toBe('NOT_APPLICABLE');
  });

  it('subscription readiness, support load and escalations follow their documented thresholds', () => {
    expect(status(facts({ application: app({ status: 'ACTIVATED' }) }), 'subscription_readiness')).toBe('RED');
    expect(status(facts({ application: app() }), 'subscription_readiness')).toBe('AMBER');
    expect(status(facts({ application: app({ facts: { subscriptionReady: true } }) }), 'subscription_readiness')).toBe('GREEN');
    expect(status(facts({ support: { open: 1, high: 0 } }), 'support_load')).toBe('AMBER');
    expect(status(facts({ support: { open: CS_THRESHOLDS.supportRedOpen, high: 0 } }), 'support_load')).toBe('RED');
    expect(status(facts({ support: { open: 1, high: 1 } }), 'support_load')).toBe('RED');
    expect(status(facts({ tasks: { openTasks: 0, openEscalations: 1, highEscalations: 0, overdue: 0 } }), 'escalations')).toBe('AMBER');
    expect(status(facts({ tasks: { openTasks: 1, openEscalations: 0, highEscalations: 0, overdue: 1 } }), 'escalations')).toBe('RED');
  });

  it('renewal and trial windows use the CS-recorded dates (past counts as RED); billing stays needs_domain_api', () => {
    const acc = (renewalDueAt: string | null, trialEndsAt: string | null = null) => facts({ account: { ownerSub: null, renewalDueAt, trialEndsAt, revision: 0 } });
    expect(status(acc(ahead(CS_THRESHOLDS.renewalRedDays)), 'renewal_window')).toBe('RED');
    expect(status(acc(ahead(CS_THRESHOLDS.renewalRedDays + 1)), 'renewal_window')).toBe('AMBER');
    expect(status(acc(ahead(CS_THRESHOLDS.renewalAmberDays + 1)), 'renewal_window')).toBe('GREEN');
    expect(status(acc(ago(3)), 'renewal_window')).toBe('RED');
    expect(status(acc(null), 'renewal_window')).toBe('UNKNOWN');
    expect(status(acc(null, ahead(CS_THRESHOLDS.trialRedDays)), 'trial_window')).toBe('RED');
    expect(status(acc(null, ahead(CS_THRESHOLDS.trialAmberDays)), 'trial_window')).toBe('AMBER');
    expect(status(acc(null), 'trial_window')).toBe('NOT_APPLICABLE');
    expect(renewalsOf(acc(ahead(10)), NOW)).toEqual(expect.objectContaining({ daysToRenewal: 10, datesSource: 'CS_RECORDED', billing: { state: 'needs_domain_api', owner: 'product' } }));
  });

  it('overallHealth delegates to the D-71 canonical definition (a single worst-known support indicator keeps its status); UNKNOWN / NOT_APPLICABLE never count', () => {
    const i = (s: Indicator['status']): Indicator => ({ key: 'support_load', status: s, value: null, source: '', formula: '' });
    expect(overallHealth([i('GREEN'), i('UNKNOWN'), i('NOT_APPLICABLE')])).toBe('GREEN');
    expect(overallHealth([i('GREEN'), i('AMBER')])).toBe('AMBER');
    expect(overallHealth([i('AMBER'), i('RED'), i('GREEN')])).toBe('RED');
    expect(overallHealth([i('UNKNOWN'), i('NOT_APPLICABLE')])).toBe('UNKNOWN');
    // D-71: weighted across dimensions — a lone GREEN support indicator stays GREEN only because it is the only known dimension.
    expect(overallHealth([i('GREEN'), i('GREEN')])).toBe('GREEN');
  });

  it('D-71: operational_reliability counts failed/dead inbound events as RED, processed-only events as GREEN and absence as UNKNOWN', () => {
    expect(status(facts(), 'operational_reliability')).toBe('UNKNOWN');
    expect(status(facts({ integrationEventsInWindow: 3 }), 'operational_reliability')).toBe('GREEN');
    expect(status(facts({ integrationEventsInWindow: 3, integrationFailuresInWindow: 1 }), 'operational_reliability')).toBe('RED');
    expect(status(facts({ integrationFailuresInWindow: 2 }), 'operational_reliability')).toBe('RED');
  });

  it('D-71: orgRow uses the canonical weighted aggregate and a severe event overrides an otherwise healthy row to RED', () => {
    const healthy = facts({
      product: null,
      application: app({ status: 'ACTIVATED', createdAt: ago(90), lastActivityAt: ago(1), mandatoryTotal: 4, mandatoryVerified: 4, submittedAt: ago(90), activatedAt: ago(30), facts: { agreementsSigned: true, subscriptionReady: true, workspaceProvisioned: true } }),
      connection: null,
      listings: { live: 1, paused: 0, hasFees: true, hasNextSlot: true },
      bookingsInWindow: 2,
      firstBookingAt: ago(10),
      activationScore: 100,
      integrationEventsInWindow: 4,
      integrationFailuresInWindow: 0,
      account: { ownerSub: null, renewalDueAt: ahead(120), trialEndsAt: ahead(30), revision: 0 },
    });
    const row = orgRow(healthy, NOW);
    expect(row.indicators).toEqual(expect.objectContaining({
      onboarding_progress: 'GREEN', activation_milestones: 'GREEN', setup_signals: 'GREEN', listing_status: 'GREEN',
      adoption_bookings: 'GREEN', subscription_readiness: 'GREEN', support_load: 'GREEN', escalations: 'GREEN',
      renewal_window: 'GREEN', trial_window: 'GREEN', operational_reliability: 'GREEN',
    }));
    expect(row.health).toBe('GREEN');
    expect(row.healthScore).toBe(100);
    expect(row.healthAggregateStatus).toBe('GREEN');
    expect(row.healthOverridden).toBe(false);
    expect(row.healthDefinitionVersion).toBe('2026-12-19.v1');
    expect(row.healthDimensions.map((d) => [d.key, d.status])).toEqual([
      ['adoption', 'GREEN'], ['successful_usage', 'GREEN'], ['retention', 'GREEN'],
      ['billing_health', 'GREEN'], ['support_burden', 'GREEN'], ['operational_reliability', 'GREEN'],
    ]);

    const overridden = orgRow({ ...healthy, severeHealthEvents: [{ ref: 'case_1', kind: 'SAFETY', severity: 'HIGH' }] }, NOW);
    expect(overridden.health).toBe('RED');
    expect(overridden.healthAggregateStatus).toBe('GREEN');
    expect(overridden.healthScore).toBe(100);
    expect(overridden.healthOverridden).toBe(true);
    expect(overridden.healthOverride).toEqual({ ref: 'case_1', kind: 'SAFETY', severity: 'HIGH' });

    const reliability = orgRow({ ...healthy, severeHealthEvents: [{ ref: 'inc_9', kind: 'RELIABILITY', severity: 'CRITICAL' }] }, NOW);
    expect(reliability.health).toBe('RED');
    expect(reliability.healthOverridden).toBe(true);
    expect(reliability.healthDimensions.find((d) => d.key === 'operational_reliability')?.status).toBe('RED');

    // Pure and deterministic: same facts and clock give an identical row.
    expect(orgRow(structuredClone(healthy), new Date(NOW))).toEqual(row);
  });

  it('rows filter by health, owner (me / unassigned / sub), product and name (Arabic too), and sort RED first', () => {
    const rows = [
      orgRow(facts({
        orgRef: 'a',
        connection: conn({
          liveAt: ago(1), registrationId: 'pr_d1', credentialsStatus: 'PASSED',
          readinessSteps: [{ key: 'services', status: 'done' }], readinessCounts: { services: 2 },
        }),
        verticalBookingsInWindow: 3, firstVerticalBookingAt: ago(1),
        account: { ownerSub: 'me-sub', renewalDueAt: null, trialEndsAt: null, revision: 0 },
      }), NOW),
      orgRow(facts({ orgRef: 'b', product: 'LAB', name: 'Cairo Lab', nameAr: 'معمل القاهرة', support: { open: 5, high: 0 } }), NOW),
      orgRow(facts({ orgRef: 'c', support: { open: 1, high: 0 } }), NOW),
    ];
    expect(sortRows([...rows]).map((r) => r.orgRef)).toEqual(['b', 'c', 'a']);
    expect(filterRows(rows, { health: 'red' }, 'x').map((r) => r.orgRef)).toEqual(['b']);
    expect(filterRows(rows, { owner: 'me' }, 'me-sub').map((r) => r.orgRef)).toEqual(['a']);
    expect(filterRows(rows, { owner: 'unassigned' }, 'me-sub').map((r) => r.orgRef)).toEqual(['b', 'c']);
    expect(filterRows(rows, { product: 'lab' }, 'x').map((r) => r.orgRef)).toEqual(['b']);
    expect(filterRows(rows, { q: 'القاهرة' }, 'x').map((r) => r.orgRef)).toEqual(['b']);
    expect(portfolioSummary(rows, 'me-sub')).toEqual(expect.objectContaining({ total: 3, mine: 1, unassigned: 2, byHealth: { RED: 1, AMBER: 1, GREEN: 1, UNKNOWN: 0 } }));
  });

  it('new tasks: validated fields; an escalation needs a reason, starts at tier 1 and gets the SLA due date of its priority', () => {
    expect(parseNewTask({ orgRef: 'org-1', title: 'Call about onboarding' }, NOW)).toEqual(expect.objectContaining({ kind: 'TASK', category: 'OTHER', priority: 'NORMAL', escalationLevel: 0, dueAt: null }));
    expect(parseNewTask({ orgRef: 'org-1', title: 'Blocked', kind: 'ESCALATION' }, NOW)).toEqual(expect.objectContaining({ code: 'ESCALATION_REASON_REQUIRED' }));
    const e = parseNewTask({ orgRef: 'org-1', title: 'Blocked on docs', kind: 'escalation', priority: 'high', escalationReason: 'ONBOARDING_BLOCKED' }, NOW);
    expect(e).toEqual(expect.objectContaining({ kind: 'ESCALATION', escalationLevel: 1, escalationReason: 'ONBOARDING_BLOCKED', dueAt: new Date(NOW.getTime() + ESCALATION_SLA_HOURS.HIGH * 3_600_000) }));
    expect(parseNewTask({ orgRef: 'bad ref!', title: 'x title' }, NOW)).toEqual(expect.objectContaining({ code: 'ORG_REF_INVALID' }));
    expect(parseNewTask({ orgRef: 'org-1', title: 'ok' }, NOW)).toEqual(expect.objectContaining({ code: 'TITLE_INVALID' }));
    expect(parseNewTask({ orgRef: 'org-1', title: 'fine title', category: 'BILLING' }, NOW)).toEqual(expect.objectContaining({ code: 'CATEGORY_INVALID' }));
  });

  it('task patches: optimistic revision, legal transitions only, closedAt on close, escalate raises the tier up to the max', () => {
    const row = { status: 'OPEN', kind: 'TASK', priority: 'NORMAL', escalationLevel: 0, escalationReason: null, revision: 2, closedAt: null };
    expect(planTaskPatch(row, { revision: 1, status: 'DONE' }, NOW)).toEqual(expect.objectContaining({ code: 'REVISION_CONFLICT', status: 409 }));
    expect(planTaskPatch(row, { revision: 2, status: 'DONE' }, NOW)).toEqual({ patch: { status: 'DONE', closedAt: NOW }, events: ['status:OPEN->DONE'] });
    expect(planTaskPatch({ ...row, status: 'DONE' }, { revision: 2, status: 'IN_PROGRESS' }, NOW)).toEqual(expect.objectContaining({ code: 'ILLEGAL_TRANSITION', status: 409 }));
    expect(planTaskPatch({ ...row, status: 'DONE' }, { revision: 2, status: 'OPEN' }, NOW)).toEqual({ patch: { status: 'OPEN', closedAt: null }, events: ['status:DONE->OPEN'] });
    expect(planTaskPatch(row, { revision: 2, escalate: true }, NOW)).toEqual(expect.objectContaining({ code: 'ESCALATION_REASON_REQUIRED' }));
    expect(planTaskPatch(row, { revision: 2, escalate: true, escalationReason: 'CUSTOMER_AT_RISK' }, NOW)).toEqual({ patch: { kind: 'ESCALATION', escalationLevel: 1, escalationReason: 'CUSTOMER_AT_RISK' }, events: ['escalate:0->1'] });
    expect(planTaskPatch({ ...row, kind: 'ESCALATION', escalationLevel: 3, escalationReason: 'OTHER' }, { revision: 2, escalate: true }, NOW)).toEqual(expect.objectContaining({ code: 'ESCALATION_MAX' }));
    expect(planTaskPatch({ ...row, status: 'CANCELLED' }, { revision: 2, escalate: true, escalationReason: 'OTHER' }, NOW)).toEqual(expect.objectContaining({ code: 'ESCALATE_CLOSED' }));
    expect(planTaskPatch(row, { revision: 2 }, NOW)).toEqual(expect.objectContaining({ code: 'NOTHING_TO_CHANGE' }));
    expect(canTransition('BLOCKED', 'DONE')).toBe(false);
  });

  it('overdue and counters only consider open tasks', () => {
    const due = new Date(NOW.getTime() - 1);
    expect(isOverdue({ status: 'OPEN', dueAt: due }, NOW)).toBe(true);
    expect(isOverdue({ status: 'DONE', dueAt: due }, NOW)).toBe(false);
    expect(taskCounters([
      { kind: 'TASK', status: 'OPEN', priority: 'NORMAL', dueAt: due },
      { kind: 'ESCALATION', status: 'IN_PROGRESS', priority: 'URGENT', dueAt: null },
      { kind: 'ESCALATION', status: 'DONE', priority: 'HIGH', dueAt: due },
    ], NOW)).toEqual({ openTasks: 1, openEscalations: 1, highEscalations: 1, overdue: 1 });
  });

  it('account patches: revision required once the account exists; dates and owner validated', () => {
    expect(parseAccountPatch({ ownerSub: 'staff-1' }, null)).toEqual({ patch: { ownerSub: 'staff-1' } });
    expect(parseAccountPatch({ ownerSub: 'staff-1' }, 3)).toEqual(expect.objectContaining({ code: 'REVISION_CONFLICT', status: 409 }));
    expect(parseAccountPatch({ revision: 3, renewalDueAt: '2027-09-01', trialEndsAt: null }, 3)).toEqual({ patch: { renewalDueAt: new Date('2027-09-01'), trialEndsAt: null } });
    expect(parseAccountPatch({ revision: 3, renewalDueAt: 'soon' }, 3)).toEqual(expect.objectContaining({ code: 'DATE_INVALID' }));
    expect(parseAccountPatch({ revision: 3 }, 3)).toEqual(expect.objectContaining({ code: 'NOTHING_TO_CHANGE' }));
  });

  it('reports: renewals within the horizon, escalations by priority and median age, onboarding funnel and stalled list', () => {
    const fs = [
      facts({ orgRef: 'r1', account: { ownerSub: null, renewalDueAt: ahead(20), trialEndsAt: null, revision: 0 } }),
      facts({ orgRef: 'r2', account: { ownerSub: null, renewalDueAt: ahead(200), trialEndsAt: ahead(5), revision: 0 } }),
      facts({ orgRef: 'r3', application: app({ lastActivityAt: ago(20) }) }),
    ];
    const rows = fs.map((f) => orgRow(f, NOW));
    const renewals = buildReport('renewals', { rows, facts: fs, tasks: [], now: NOW, callerSub: 'x' });
    expect(renewals.rows.map((r) => (r as { orgRef: string }).orgRef)).toEqual(['r2', 'r1']);
    expect(renewals.summary).toEqual({ renewals: { past: 0, d30: 1, d60: 0, d90: 0 }, trials: { past: 0, d30: 1, d60: 0, d90: 0 } });
    const t = (id: string, priority: string, hoursAgo: number) => ({ id, orgRef: 'r1', kind: 'ESCALATION', status: 'OPEN', priority, escalationLevel: 1, escalationReason: 'OTHER', assigneeSub: null, dueAt: null, createdAt: new Date(NOW.getTime() - hoursAgo * 3_600_000) });
    const esc = buildReport('escalations', { rows, facts: fs, tasks: [t('t1', 'LOW', 2), t('t2', 'URGENT', 10), t('t3', 'HIGH', 4)], now: NOW, callerSub: 'x' });
    expect(esc.summary).toEqual(expect.objectContaining({ open: 3, medianAgeHours: 4, byPriority: { LOW: 1, NORMAL: 0, HIGH: 1, URGENT: 1 } }));
    expect(esc.rows.map((r) => (r as { id: string }).id)).toEqual(['t2', 't3', 't1']);
    const ob = buildReport('onboarding', { rows, facts: fs, tasks: [], now: NOW, callerSub: 'x' });
    expect(ob.summary).toEqual(expect.objectContaining({ organisations: 3, stalled: 1 }));
    expect(ob.rows).toEqual([expect.objectContaining({ orgRef: 'r3', daysSinceActivity: 20 })]);
    const portfolio = buildReport('portfolio', { rows, facts: fs, tasks: [], now: NOW, callerSub: 'x' });
    expect(portfolio.rows).toHaveLength(3);
  });

  it('CSV: BOM, CRLF, quoting, formula-injection guard on text only (negative day counts stay numbers)', () => {
    const csv = toCsv(['a', 'b', 'c'], [{ a: '=HYPERLINK("x")', b: -5, c: 'x,y' }, { a: 'عيادة', b: null, c: 'He said "hi"' }]);
    expect(csv.startsWith('\ufeffa,b,c\r\n')).toBe(true);
    expect(csv).toContain(`"'=HYPERLINK(""x"")",-5,"x,y"\r\n`);
    expect(csv).toContain('عيادة,,"He said ""hi"""\r\n');
  });
});
