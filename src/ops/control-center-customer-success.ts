/**
 * Kiorly for Business — Customer Success Center: pure rules (no Nest, no Prisma, no clock reads).
 *
 * Every health indicator is deterministic: it names its system of record and its formula, and its thresholds are the PROPOSED_DEFAULT constants below
 * (Docs/NEEDS_HUMAN.md). D-71: overall customer health is computed by the ONE canonical, versioned definition in customer-health.ts
 * (CUSTOMER_HEALTH_DEFINITION_VERSION) — six weighted dimensions over these indicators, with a severe SAFETY / RELIABILITY override.
 * There is no AI scoring. Subscription billing stays in each Kiorly product (`needs_domain_api`); renewal and trial dates here are what Customer Success recorded, labelled as such.
 * OPS-02 product adoption (vertical-specific activation milestones) lives in control-center-product-adoption.ts and is projected into CS org/report surfaces.
 */

import {
  normalizeAdoptionVertical, projectProductAdoption, readinessCountsOf,
  type ProductAdoptionFacts,
} from './control-center-product-adoption';
import {
  CUSTOMER_HEALTH_DEFINITION, CUSTOMER_HEALTH_DEFINITION_VERSION, computeCustomerHealth, customerHealthRuleText,
  type CustomerHealthResult, type SevereCustomerHealthEvent,
} from './customer-health';

export {
  CUSTOMER_HEALTH_DEFINITION, CUSTOMER_HEALTH_DEFINITION_VERSION, customerHealthRuleText, computeCustomerHealth,
};
export type { CustomerHealthResult, SevereCustomerHealthEvent };

export const CS_ENABLE_ENV = 'CONTROL_CENTER_CUSTOMER_SUCCESS_ENABLED';

/** OFF by default: only an explicit true / 1 / on enables the Customer Success Center. */
export function customerSuccessEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[CS_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function customerSuccessDenial(env: NodeJS.ProcessEnv = process.env): { code: 'FEATURE_DISABLED'; key: string; scope: 'env'; message: string } | null {
  if (customerSuccessEnabled(env)) return null;
  return { code: 'FEATURE_DISABLED', key: CS_ENABLE_ENV, scope: 'env', message: `Customer Success Center is off (set ${CS_ENABLE_ENV}=true to enable)` };
}

// ── roles (the guard is the authority; these mirror it for defence in depth and for the capabilities the UI shows) ──

const BREAK_GLASS = ['platform_owner', 'super_admin'] as const;
/** Read the portfolio, an organisation and the task list. */
export const CS_READ_ROLES: readonly string[] = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin', 'kiorly_ops', 'kiorly_support', 'kiorly_sales'];
/** Create, update and escalate tasks. */
export const CS_TASK_WRITE_ROLES: readonly string[] = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin', 'kiorly_ops', 'kiorly_support'];
/** Assign the CS owner and record renewal / trial dates. */
export const CS_ACCOUNT_WRITE_ROLES: readonly string[] = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin'];
/** Portfolio, renewals, escalations and onboarding reports (JSON). */
export const CS_REPORT_ROLES: readonly string[] = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin', 'kiorly_ops'];
/** CSV export of a report (bulk data leaves the console). */
export const CS_EXPORT_ROLES: readonly string[] = [...BREAK_GLASS, 'business_super_admin', 'kiorly_admin'];

export interface CsCapabilities { read: boolean; writeTasks: boolean; manageAccounts: boolean; reports: boolean; exportCsv: boolean }
export function csCapabilities(roles: readonly string[]): CsCapabilities {
  const has = (list: readonly string[]) => roles.some((r) => list.includes(r));
  return { read: has(CS_READ_ROLES), writeTasks: has(CS_TASK_WRITE_ROLES), manageAccounts: has(CS_ACCOUNT_WRITE_ROLES), reports: has(CS_REPORT_ROLES), exportCsv: has(CS_EXPORT_ROLES) };
}

// ── thresholds (PROPOSED_DEFAULT, NEEDS_HUMAN) ──

export interface CsThresholds {
  staleActivityDays: number; onboardingStallDays: number; adoptionWindowDays: number;
  activationScoreRedBelow: number; supportRedOpen: number;
  renewalRedDays: number; renewalAmberDays: number; trialRedDays: number; trialAmberDays: number;
  reportHorizonDays: number;
}
export const CS_THRESHOLDS: CsThresholds = {
  staleActivityDays: 7, onboardingStallDays: 30, adoptionWindowDays: 30,
  activationScoreRedBelow: 60, supportRedOpen: 3,
  renewalRedDays: 30, renewalAmberDays: 90, trialRedDays: 7, trialAmberDays: 14,
  reportHorizonDays: 90,
};

/** Escalation SLA when no due date is given (hours, PROPOSED_DEFAULT). */
export const ESCALATION_SLA_HOURS: Record<CsPriority, number> = { URGENT: 4, HIGH: 24, NORMAL: 72, LOW: 168 };

// ── facts the service gathers per organisation from the existing systems of record ──

export interface CsOrgFacts {
  orgRef: string;
  market: string;
  product: string | null;
  name: string | null;
  nameAr: string | null;
  canonicalOrgId: string | null;
  application: {
    id: string; status: string; createdAt: string; lastActivityAt: string | null;
    mandatoryTotal: number; mandatoryVerified: number;
    facts: { agreementsSigned?: boolean; subscriptionReady?: boolean; payReady?: boolean; workspaceProvisioned?: boolean; marketplaceEligible?: boolean };
    submittedAt: string | null; activatedAt: string | null;
  } | null;
  connection: {
    id: string; kind: string; status: string; approvedAt: string | null; liveAt: string | null;
    stepsDone: number; stepsTotal: number; registrationId: string | null;
    readinessSteps: Array<{ key: string; status: string }>;
    readinessCounts: Record<string, number>;
    handshakeStatus: string | null; credentialsStatus: string | null;
  } | null;
  listings: { live: number; paused: number; hasFees: boolean; hasNextSlot: boolean };
  bookingsInWindow: number;
  firstBookingAt: string | null;
  /** OPS-02: VerticalBooking CONFIRMED counts / first-at for DENTAL|RADIOLOGY|NURSE (operational metadata only). */
  verticalBookingsInWindow: number;
  firstVerticalBookingAt: string | null;
  /** OPS-02: SUCCESSFUL (PROCESSED) inbound integration event count for PHARMACY|LAB (eventType + orgId only; payload never read). */
  integrationEventsInWindow: number;
  /** Failed / dead inbound integration events in the same window (operational_reliability indicator). */
  integrationFailuresInWindow?: number;
  firstIntegrationEventAt: string | null;
  partnerRegistrationActive: boolean | null;
  openSignals: string[];
  /** Score of the OB-36 provider-success rule (100 − weights of open signal kinds); null when the evaluator has never run. */
  activationScore: number | null;
  support: { open: number; high: number };
  tasks: { openTasks: number; openEscalations: number; highEscalations: number; overdue: number };
  account: { ownerSub: string | null; renewalDueAt: string | null; trialEndsAt: string | null; revision: number } | null;
  /** D-71 severe override inputs: active HIGH/CRITICAL Trust & Safety cases (SAFETY) and active SEV1/SEV2 incidents for the market (RELIABILITY). */
  severeHealthEvents?: SevereCustomerHealthEvent[];
  /** D-65: organisation-level synthetic/test/demo marker (registry heuristic). Synthetic organisations never count as active usage. */
  syntheticOrg?: boolean;
}

export type IndicatorStatus = 'GREEN' | 'AMBER' | 'RED' | 'UNKNOWN' | 'NOT_APPLICABLE';
export interface Indicator { key: IndicatorKey; status: IndicatorStatus; value: number | string | null; source: string; formula: string }

export const INDICATOR_KEYS = [
  'onboarding_progress', 'activation_milestones', 'setup_signals', 'listing_status', 'adoption_bookings',
  'subscription_readiness', 'support_load', 'escalations', 'renewal_window', 'trial_window', 'operational_reliability',
] as const;
export type IndicatorKey = (typeof INDICATOR_KEYS)[number];

/** The documented catalogue: one row per indicator (system of record, formula, thresholds). Docs/CONTROL_CENTER.md carries the same table. */
export const INDICATOR_CATALOGUE: ReadonlyArray<{ key: IndicatorKey; source: string; formula: string; thresholds: string }> = [
  { key: 'onboarding_progress', source: 'ProviderApplication.record (status, tasks, lastActivityAt)', formula: 'mandatory tasks VERIFIED ÷ mandatory tasks (percent, floored)', thresholds: `GREEN status ACTIVATED; RED status REJECTED/SUSPENDED/WITHDRAWN/EXPIRED or no activity for ${CS_THRESHOLDS.staleActivityDays} days; AMBER otherwise; NOT_APPLICABLE without an application` },
  { key: 'activation_milestones', source: 'ProviderApplication + PartnerConnection + Provider + BookingIntent', formula: 'milestones reached ÷ applicable milestones (see MILESTONES)', thresholds: `GREEN every applicable milestone reached; AMBER activated with later milestones open; RED not activated ${CS_THRESHOLDS.onboardingStallDays} days after the application started; UNKNOWN without application or connection` },
  { key: 'setup_signals', source: 'ProviderSuccessSignal (resolvedAt IS NULL), OB-36 rule', formula: '100 − Σ weight(open signal kinds) (provider-success healthScore)', thresholds: `GREEN 100; AMBER ${CS_THRESHOLDS.activationScoreRedBelow}–99; RED below ${CS_THRESHOLDS.activationScoreRedBelow}; UNKNOWN until the OB-36 evaluator has run` },
  { key: 'listing_status', source: 'PartnerConnection.status + Provider.status (tenantId = orgRef)', formula: 'connection status, or count of LIVE listings', thresholds: 'GREEN LIVE; AMBER connection in onboarding / APPROVED; RED PAUSED; NOT_APPLICABLE without connection or listing' },
  { key: 'adoption_bookings', source: 'OPS-02 vertical workflow utilization (BookingIntent / VerticalBooking / inbound integration events — no clinical payloads)', formula: `successful workflows in the last ${CS_THRESHOLDS.adoptionWindowDays} days for the org vertical`, thresholds: `GREEN ≥ 1; RED 0 when LIVE for more than ${CS_THRESHOLDS.adoptionWindowDays} days; AMBER 0 when LIVE more recently; NOT_APPLICABLE when not LIVE` },
  { key: 'subscription_readiness', source: 'ProviderApplication.record.facts.subscriptionReady (provisioning engine)', formula: 'subscriptionReady fact (billing itself stays in the product: needs_domain_api)', thresholds: 'GREEN true; RED false after activation; AMBER false during onboarding; UNKNOWN without an application' },
  { key: 'support_load', source: 'ControlCenterSupportTicket (productScope business, status OPEN|IN_PROGRESS, tenantId = orgRef or organizationId = canonical org)', formula: 'count of open tickets; count of HIGH', thresholds: `GREEN 0; AMBER 1–${CS_THRESHOLDS.supportRedOpen - 1}; RED ≥ ${CS_THRESHOLDS.supportRedOpen} or any HIGH` },
  { key: 'escalations', source: 'CustomerSuccessTask (kind ESCALATION, status OPEN|IN_PROGRESS|BLOCKED)', formula: 'count of open escalations; HIGH/URGENT; overdue tasks', thresholds: 'GREEN none; AMBER any open LOW/NORMAL; RED any HIGH/URGENT escalation or any overdue task' },
  { key: 'renewal_window', source: 'CustomerSuccessAccount.renewalDueAt (CS-recorded)', formula: 'days until the recorded renewal date', thresholds: `GREEN > ${CS_THRESHOLDS.renewalAmberDays}; AMBER ${CS_THRESHOLDS.renewalRedDays + 1}–${CS_THRESHOLDS.renewalAmberDays}; RED ≤ ${CS_THRESHOLDS.renewalRedDays} or past; UNKNOWN not recorded` },
  { key: 'trial_window', source: 'CustomerSuccessAccount.trialEndsAt (CS-recorded)', formula: 'days until the recorded trial end', thresholds: `GREEN > ${CS_THRESHOLDS.trialAmberDays}; AMBER ${CS_THRESHOLDS.trialRedDays + 1}–${CS_THRESHOLDS.trialAmberDays}; RED ≤ ${CS_THRESHOLDS.trialRedDays} or past; NOT_APPLICABLE not recorded` },
  { key: 'operational_reliability', source: `InboundEventInbox (state PROCESSED vs FAILED|DEAD, orgId mapped to the organisation), last ${CS_THRESHOLDS.adoptionWindowDays} days`, formula: 'count of failed/dead inbound events vs processed events in the window', thresholds: 'GREEN ≥ 1 processed event and 0 failed/dead; RED any failed/dead event; UNKNOWN without inbound events in the window (no data invented)' },
];
const CAT = new Map(INDICATOR_CATALOGUE.map((c) => [c.key, c]));

const DAY = 86_400_000;
const daysBetween = (fromMs: number, toIso: string) => Math.floor((Date.parse(toIso) - fromMs) / DAY);
const ACTIVATED = ['ACTIVATED', 'RESTRICTED'];
const TERMINAL_APP = ['REJECTED', 'SUSPENDED', 'WITHDRAWN', 'EXPIRED'];
const NOT_SUBMITTED = ['DRAFT', 'AWAITING_SUBMISSION'];

export const MILESTONES = [
  'APPLICATION_SUBMITTED', 'DOCUMENTS_VERIFIED', 'AGREEMENTS_SIGNED', 'WORKSPACE_PROVISIONED', 'SUBSCRIPTION_READY', 'ACTIVATED', 'MARKETPLACE_LIVE', 'FIRST_BOOKING',
] as const;
export type MilestoneKey = (typeof MILESTONES)[number];
export interface Milestone { key: string; reached: boolean; at: string | null; applicable: boolean; source: string; labelEn?: string; labelAr?: string }

/** Map CS org facts onto OPS-02 product-adoption facts (operational metadata only). */
export function productAdoptionFactsFromCs(f: CsOrgFacts): ProductAdoptionFacts {
  const vertical = normalizeAdoptionVertical(f.product ?? f.connection?.kind ?? null);
  const ob = f.application
    ? (f.application.mandatoryTotal > 0
      ? Math.floor((f.application.mandatoryVerified * 100) / f.application.mandatoryTotal)
      : ACTIVATED.includes(f.application.status) ? 100 : 0)
    : null;
  return {
    orgRef: f.orgRef, market: f.market, vertical, name: f.name, nameAr: f.nameAr,
    connectionStatus: f.connection?.status ?? null, liveAt: f.connection?.liveAt ?? null,
    registrationId: f.connection?.registrationId ?? null, partnerRegistrationActive: f.partnerRegistrationActive,
    handshakeStatus: f.connection?.handshakeStatus ?? null, credentialsStatus: f.connection?.credentialsStatus ?? null,
    readinessSteps: f.connection?.readinessSteps ?? [],
    readinessCounts: f.connection?.readinessCounts ?? readinessCountsOf(null),
    listingsLive: f.listings.live, listingHasFees: f.listings.hasFees, listingHasNextSlot: f.listings.hasNextSlot,
    applicationStatus: f.application?.status ?? null, onboardingPct: ob,
    subscriptionReady: f.application ? !!f.application.facts.subscriptionReady : null,
    workspaceProvisioned: f.application ? !!f.application.facts.workspaceProvisioned : null,
    firstMarketplaceBookingAt: f.firstBookingAt, marketplaceBookingsInWindow: f.bookingsInWindow,
    firstVerticalBookingAt: f.firstVerticalBookingAt, verticalBookingsInWindow: f.verticalBookingsInWindow,
    integrationEventsInWindow: f.integrationEventsInWindow, firstIntegrationEventAt: f.firstIntegrationEventAt,
    // FINAL-020: standalone product workflows require a signed product adoption partner read (not marketplace bookings).
    firstStandaloneWorkflowAt: null,
    standaloneWorkflowsInWindow: 0,
    standaloneWorkflowKind: null,
    syntheticOrg: f.syntheticOrg === true,
    standaloneWindowDays: null,
  };
}

/**
 * Legacy workflow utilization proxy used by the adoption_bookings indicator (vertical-specific).
 * NOTE (D-65): these counters include confirmed bookings / processed inbound messages — proxies that
 * cannot prove a completed transaction. They are NOT canonical active usage. The versioned D-65
 * canonical count is `activeUsage` on the product-adoption projection
 * (`ACTIVE_USAGE_DEFINITION_VERSION`); migrating this indicator to completion evidence needs the
 * vertical adapters and stays a residual.
 */
export function workflowUtilizationOf(f: CsOrgFacts): number {
  const v = normalizeAdoptionVertical(f.product ?? f.connection?.kind ?? null);
  if (v === 'CLINIC') return f.bookingsInWindow;
  if (v === 'NURSE' || v === 'DENTAL' || v === 'RADIOLOGY') return f.verticalBookingsInWindow;
  if (v === 'PHARMACY' || v === 'LAB') return f.integrationEventsInWindow;
  return f.bookingsInWindow || f.verticalBookingsInWindow || f.integrationEventsInWindow;
}

/**
 * Activation milestones. When the organisation's product vertical is known, OPS-02 vertical-specific
 * milestones are used (Clinic ≠ Pharmacy ≠ Lab ≠ Radiology ≠ Dental ≠ Nursing). Otherwise the legacy
 * application + marketplace milestone set applies.
 */
export function milestonesFor(f: CsOrgFacts): Milestone[] {
  const vertical = normalizeAdoptionVertical(f.product ?? f.connection?.kind ?? null);
  if (vertical) {
    const projected = projectProductAdoption(productAdoptionFactsFromCs(f), CS_THRESHOLDS.adoptionWindowDays);
    return projected.milestones.map((m) => ({
      key: m.key, reached: m.reached, at: m.at, applicable: m.applicable, source: m.source, labelEn: m.labelEn, labelAr: m.labelAr,
    }));
  }
  const a = f.application; const hasApp = !!a; const onMarket = !!f.connection || f.listings.live + f.listings.paused > 0;
  const live = f.connection?.status === 'LIVE' || f.listings.live > 0;
  const app = (key: MilestoneKey, reached: boolean, at: string | null, source: string): Milestone => ({ key, reached: hasApp && reached, at: hasApp && reached ? at : null, applicable: hasApp, source });
  return [
    app('APPLICATION_SUBMITTED', !!a && !NOT_SUBMITTED.includes(a.status), a?.submittedAt ?? null, 'ProviderApplication.status / history'),
    app('DOCUMENTS_VERIFIED', !!a && a.mandatoryTotal > 0 && a.mandatoryVerified >= a.mandatoryTotal, null, 'ProviderApplication.record.tasks (mandatory, VERIFIED)'),
    app('AGREEMENTS_SIGNED', !!a?.facts.agreementsSigned, null, 'ProviderApplication.record.facts.agreementsSigned'),
    app('WORKSPACE_PROVISIONED', !!a?.facts.workspaceProvisioned, null, 'ProviderApplication.record.facts.workspaceProvisioned'),
    app('SUBSCRIPTION_READY', !!a?.facts.subscriptionReady, null, 'ProviderApplication.record.facts.subscriptionReady'),
    app('ACTIVATED', !!a && ACTIVATED.includes(a.status), a?.activatedAt ?? null, 'ProviderApplication.status'),
    { key: 'MARKETPLACE_LIVE', reached: live, at: live ? f.connection?.liveAt ?? null : null, applicable: onMarket, source: 'PartnerConnection.status / Provider.status' },
    { key: 'FIRST_BOOKING', reached: !!f.firstBookingAt, at: f.firstBookingAt, applicable: onMarket, source: 'BookingIntent (first CONFIRMED|CHECKED_IN|COMPLETED)' },
  ];
}

export function onboardingProgress(f: CsOrgFacts, now: Date) {
  const a = f.application;
  if (!a) return { stage: 'NO_APPLICATION', mandatoryVerified: 0, mandatoryTotal: 0, pct: null as number | null, daysSinceActivity: null as number | null };
  const pct = a.mandatoryTotal > 0 ? Math.floor((a.mandatoryVerified * 100) / a.mandatoryTotal) : ACTIVATED.includes(a.status) ? 100 : 0;
  const last = a.lastActivityAt ? Date.parse(a.lastActivityAt) : Date.parse(a.createdAt);
  return { stage: a.status, mandatoryVerified: a.mandatoryVerified, mandatoryTotal: a.mandatoryTotal, pct, daysSinceActivity: Math.max(0, Math.floor((now.getTime() - last) / DAY)) };
}

const ind = (key: IndicatorKey, status: IndicatorStatus, value: Indicator['value']): Indicator => ({ key, status, value, source: CAT.get(key)!.source, formula: CAT.get(key)!.formula });

/** Every indicator for one organisation. Pure and deterministic for the same facts, `now` and thresholds. */
export function indicatorsFor(f: CsOrgFacts, now: Date, t: CsThresholds = CS_THRESHOLDS): Indicator[] {
  const nowMs = now.getTime(); const a = f.application; const out: Indicator[] = [];
  const ob = onboardingProgress(f, now);
  if (!a) out.push(ind('onboarding_progress', 'NOT_APPLICABLE', null));
  else if (ACTIVATED.includes(a.status)) out.push(ind('onboarding_progress', a.status === 'ACTIVATED' ? 'GREEN' : 'AMBER', ob.pct));
  else if (TERMINAL_APP.includes(a.status) || (ob.daysSinceActivity ?? 0) > t.staleActivityDays) out.push(ind('onboarding_progress', 'RED', ob.pct));
  else out.push(ind('onboarding_progress', 'AMBER', ob.pct));

  const ms = milestonesFor(f).filter((m) => m.applicable);
  const reached = ms.filter((m) => m.reached).length;
  const msValue = ms.length ? `${reached}/${ms.length}` : null;
  if (!ms.length) out.push(ind('activation_milestones', 'UNKNOWN', null));
  else if (reached === ms.length) out.push(ind('activation_milestones', 'GREEN', msValue));
  else if (a && !ACTIVATED.includes(a.status) && daysBetween(Date.parse(a.createdAt), now.toISOString()) > t.onboardingStallDays) out.push(ind('activation_milestones', 'RED', msValue));
  else out.push(ind('activation_milestones', 'AMBER', msValue));

  if (f.activationScore === null) out.push(ind('setup_signals', 'UNKNOWN', null));
  else out.push(ind('setup_signals', f.activationScore >= 100 ? 'GREEN' : f.activationScore < t.activationScoreRedBelow ? 'RED' : 'AMBER', f.activationScore));

  const c = f.connection; const live = c?.status === 'LIVE' || f.listings.live > 0;
  if (live) out.push(ind('listing_status', 'GREEN', c?.status ?? 'LIVE'));
  else if (c?.status === 'PAUSED' || (!c && f.listings.paused > 0)) out.push(ind('listing_status', 'RED', 'PAUSED'));
  else if (c && c.status !== 'REJECTED') out.push(ind('listing_status', 'AMBER', c.status));
  else out.push(ind('listing_status', 'NOT_APPLICABLE', c?.status ?? null));

  const workflows = workflowUtilizationOf(f);
  if (!live) out.push(ind('adoption_bookings', 'NOT_APPLICABLE', null));
  else if (workflows > 0) out.push(ind('adoption_bookings', 'GREEN', workflows));
  else {
    const liveSince = c?.liveAt ? Date.parse(c.liveAt) : null;
    const longLive = liveSince === null || nowMs - liveSince > t.adoptionWindowDays * DAY;
    out.push(ind('adoption_bookings', longLive ? 'RED' : 'AMBER', 0));
  }

  if (!a) out.push(ind('subscription_readiness', 'UNKNOWN', null));
  else if (a.facts.subscriptionReady) out.push(ind('subscription_readiness', 'GREEN', 'READY'));
  else out.push(ind('subscription_readiness', ACTIVATED.includes(a.status) ? 'RED' : 'AMBER', 'NOT_READY'));

  const s = f.support;
  out.push(ind('support_load', s.open === 0 ? 'GREEN' : s.high > 0 || s.open >= t.supportRedOpen ? 'RED' : 'AMBER', s.open));

  const k = f.tasks;
  out.push(ind('escalations', k.highEscalations > 0 || k.overdue > 0 ? 'RED' : k.openEscalations > 0 ? 'AMBER' : 'GREEN', k.openEscalations));

  const renewal = f.account?.renewalDueAt ?? null;
  if (!renewal) out.push(ind('renewal_window', 'UNKNOWN', null));
  else {
    const d = daysBetween(nowMs, renewal);
    out.push(ind('renewal_window', d <= t.renewalRedDays ? 'RED' : d <= t.renewalAmberDays ? 'AMBER' : 'GREEN', d));
  }
  const trial = f.account?.trialEndsAt ?? null;
  if (!trial) out.push(ind('trial_window', 'NOT_APPLICABLE', null));
  else {
    const d = daysBetween(nowMs, trial);
    out.push(ind('trial_window', d <= t.trialRedDays ? 'RED' : d <= t.trialAmberDays ? 'AMBER' : 'GREEN', d));
  }

  // D-71 operational reliability: failed / dead inbound integration events are not successful usage.
  const failedEvents = f.integrationFailuresInWindow ?? 0;
  if (failedEvents > 0) out.push(ind('operational_reliability', 'RED', failedEvents));
  else if (f.integrationEventsInWindow > 0) out.push(ind('operational_reliability', 'GREEN', 0));
  else out.push(ind('operational_reliability', 'UNKNOWN', null));
  return out;
}

export type OverallHealth = 'GREEN' | 'AMBER' | 'RED' | 'UNKNOWN';
/**
 * D-71: the only overall-health rule is the canonical, versioned definition in customer-health.ts.
 * Kept as a compatibility wrapper for callers that already hold an indicator list.
 */
export function overallHealth(
  indicators: readonly Indicator[],
  severeEvents: readonly SevereCustomerHealthEvent[] = [],
): OverallHealth {
  return computeCustomerHealth(indicators, severeEvents).status;
}

export function adoptionOf(f: CsOrgFacts, t: CsThresholds = CS_THRESHOLDS) {
  const c = f.connection;
  return {
    listingsLive: f.listings.live, listingsPaused: f.listings.paused,
    bookingsInWindow: f.bookingsInWindow, windowDays: t.adoptionWindowDays,
    verticalBookingsInWindow: f.verticalBookingsInWindow,
    integrationEventsInWindow: f.integrationEventsInWindow,
    workflowsInWindow: workflowUtilizationOf(f),
    setupStepsDone: c?.stepsDone ?? 0, setupStepsTotal: c?.stepsTotal ?? 0,
    setupPct: c && c.stepsTotal > 0 ? Math.floor((c.stepsDone * 100) / c.stepsTotal) : null,
    openSignals: [...f.openSignals].sort(), activationScore: f.activationScore,
  };
}

export function renewalsOf(f: CsOrgFacts, now: Date) {
  const days = (iso: string | null) => (iso ? daysBetween(now.getTime(), iso) : null);
  return {
    renewalDueAt: f.account?.renewalDueAt ?? null, daysToRenewal: days(f.account?.renewalDueAt ?? null),
    trialEndsAt: f.account?.trialEndsAt ?? null, daysToTrialEnd: days(f.account?.trialEndsAt ?? null),
    datesSource: 'CS_RECORDED' as const,
    subscriptionReady: f.application ? !!f.application.facts.subscriptionReady : null,
    billing: { state: 'needs_domain_api' as const, owner: 'product' as const },
  };
}

/** One portfolio row (what the list shows); detail adds indicators, milestones and tasks. */
export function orgRow(f: CsOrgFacts, now: Date, t: CsThresholds = CS_THRESHOLDS) {
  const indicators = indicatorsFor(f, now, t);
  const health = computeCustomerHealth(indicators, f.severeHealthEvents ?? []);
  const ms = milestonesFor(f).filter((m) => m.applicable);
  const r = renewalsOf(f, now);
  return {
    orgRef: f.orgRef, name: f.name, nameAr: f.nameAr, product: f.product, market: f.market,
    ownerSub: f.account?.ownerSub ?? null,
    health: health.status,
    healthScore: health.aggregateScore,
    healthAggregateStatus: health.aggregateStatus,
    healthOverridden: health.overridden,
    healthOverride: health.override,
    healthDefinitionVersion: health.version,
    healthDimensions: health.dimensions.map((d) => ({ key: d.key, weight: d.weight, status: d.status })),
    indicators: Object.fromEntries(indicators.map((i) => [i.key, i.status])) as Record<IndicatorKey, IndicatorStatus>,
    onboardingPct: onboardingProgress(f, now).pct,
    milestonesReached: ms.filter((m) => m.reached).length, milestonesTotal: ms.length,
    bookingsInWindow: f.bookingsInWindow,
    renewalDueAt: r.renewalDueAt, daysToRenewal: r.daysToRenewal, trialEndsAt: r.trialEndsAt, daysToTrialEnd: r.daysToTrialEnd,
    openTasks: f.tasks.openTasks, openEscalations: f.tasks.openEscalations, overdue: f.tasks.overdue,
  };
}
export type CsOrgRow = ReturnType<typeof orgRow>;

export interface RowFilter { health?: string; owner?: string; product?: string; q?: string }
/** Filters only narrow the caller's already-scoped rows. `owner` = 'me' | 'unassigned' | a sub. */
export function filterRows(rows: readonly CsOrgRow[], f: RowFilter, callerSub: string): CsOrgRow[] {
  const q = f.q?.trim().toLowerCase();
  return rows.filter((r) =>
    (!f.health || r.health === f.health.toUpperCase()) &&
    (!f.product || (r.product ?? '').toUpperCase() === f.product.toUpperCase()) &&
    (!f.owner || (f.owner === 'me' ? r.ownerSub === callerSub : f.owner === 'unassigned' ? !r.ownerSub : r.ownerSub === f.owner)) &&
    (!q || r.orgRef.toLowerCase().includes(q) || (r.name ?? '').toLowerCase().includes(q) || (r.nameAr ?? '').includes(f.q!.trim())));
}

const HEALTH_ORDER: Record<OverallHealth, number> = { RED: 0, AMBER: 1, UNKNOWN: 2, GREEN: 3 };
export const sortRows = (rows: CsOrgRow[]): CsOrgRow[] =>
  rows.sort((a, b) => HEALTH_ORDER[a.health] - HEALTH_ORDER[b.health] || b.openEscalations - a.openEscalations || a.orgRef.localeCompare(b.orgRef));

export function portfolioSummary(rows: readonly CsOrgRow[], callerSub: string, t: CsThresholds = CS_THRESHOLDS) {
  const byHealth: Record<OverallHealth, number> = { RED: 0, AMBER: 0, GREEN: 0, UNKNOWN: 0 };
  for (const r of rows) byHealth[r.health]++;
  return {
    total: rows.length, byHealth,
    unassigned: rows.filter((r) => !r.ownerSub).length,
    mine: rows.filter((r) => r.ownerSub === callerSub).length,
    renewalsDue: rows.filter((r) => r.daysToRenewal !== null && r.daysToRenewal <= t.renewalRedDays).length,
    trialsEnding: rows.filter((r) => r.daysToTrialEnd !== null && r.daysToTrialEnd <= t.trialAmberDays).length,
    openEscalations: rows.reduce((s, r) => s + r.openEscalations, 0),
    overdueTasks: rows.reduce((s, r) => s + r.overdue, 0),
  };
}

// ── tasks and escalations ──

export const CS_TASK_KINDS = ['TASK', 'ESCALATION'] as const;
export const CS_TASK_CATEGORIES = ['ONBOARDING', 'ACTIVATION', 'ADOPTION', 'RENEWAL', 'TRIAL', 'SUPPORT', 'OTHER'] as const;
export const CS_TASK_STATUSES = ['OPEN', 'IN_PROGRESS', 'BLOCKED', 'DONE', 'CANCELLED'] as const;
export const CS_OPEN_STATUSES: readonly CsTaskStatus[] = ['OPEN', 'IN_PROGRESS', 'BLOCKED'];
export const CS_PRIORITIES = ['LOW', 'NORMAL', 'HIGH', 'URGENT'] as const;
export const CS_ESCALATION_REASONS = ['CUSTOMER_AT_RISK', 'ONBOARDING_BLOCKED', 'PRODUCT_ISSUE', 'BILLING_QUESTION', 'RENEWAL_RISK', 'OTHER'] as const;
export const CS_MAX_ESCALATION_LEVEL = 3;
export type CsTaskStatus = (typeof CS_TASK_STATUSES)[number];
export type CsPriority = (typeof CS_PRIORITIES)[number];

/** Allowed status moves. A closed task (DONE / CANCELLED) can only be reopened. */
export const CS_TRANSITIONS: Readonly<Record<CsTaskStatus, readonly CsTaskStatus[]>> = {
  OPEN: ['IN_PROGRESS', 'BLOCKED', 'DONE', 'CANCELLED'],
  IN_PROGRESS: ['OPEN', 'BLOCKED', 'DONE', 'CANCELLED'],
  BLOCKED: ['OPEN', 'IN_PROGRESS', 'CANCELLED'],
  DONE: ['OPEN'],
  CANCELLED: ['OPEN'],
};
export const canTransition = (from: string, to: string): boolean => (CS_TRANSITIONS[from as CsTaskStatus] ?? []).includes(to as CsTaskStatus);

const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null => {
  const s = typeof v === 'string' ? v.trim().toUpperCase() : '';
  return (list as readonly string[]).includes(s) ? (s as T) : null;
};
export const ORG_REF_RE = /^[A-Za-z0-9_.:-]{2,128}$/;
export const SUB_RE = /^[A-Za-z0-9_.:@|-]{1,128}$/;

export type TaskInputError = { code: string; message: string };
export interface NewTask { orgRef: string; kind: 'TASK' | 'ESCALATION'; category: string; title: string; priority: CsPriority; escalationLevel: number; escalationReason: string | null; supportTicketId: string | null; assigneeSub: string | null; dueAt: Date | null }

/** Validates a create body. Escalations need a reason code; their due date defaults to the SLA of their priority. */
export function parseNewTask(b: Record<string, unknown>, now: Date): NewTask | TaskInputError {
  const orgRef = typeof b.orgRef === 'string' ? b.orgRef.trim() : '';
  if (!ORG_REF_RE.test(orgRef)) return { code: 'ORG_REF_INVALID', message: 'orgRef is invalid' };
  const kind = oneOf(CS_TASK_KINDS, b.kind ?? 'TASK');
  if (!kind) return { code: 'KIND_INVALID', message: 'kind must be TASK or ESCALATION' };
  const category = oneOf(CS_TASK_CATEGORIES, b.category ?? 'OTHER');
  if (!category) return { code: 'CATEGORY_INVALID', message: `category must be one of ${CS_TASK_CATEGORIES.join(', ')}` };
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (title.length < 3 || title.length > 160) return { code: 'TITLE_INVALID', message: 'title must be 3–160 characters' };
  const priority = oneOf(CS_PRIORITIES, b.priority ?? 'NORMAL');
  if (!priority) return { code: 'PRIORITY_INVALID', message: 'priority must be LOW, NORMAL, HIGH or URGENT' };
  let escalationReason: string | null = null;
  if (kind === 'ESCALATION') {
    escalationReason = oneOf(CS_ESCALATION_REASONS, b.escalationReason);
    if (!escalationReason) return { code: 'ESCALATION_REASON_REQUIRED', message: `escalationReason must be one of ${CS_ESCALATION_REASONS.join(', ')}` };
  }
  const supportTicketId = typeof b.supportTicketId === 'string' && b.supportTicketId.trim() ? b.supportTicketId.trim() : null;
  if (supportTicketId && !/^[A-Za-z0-9_-]{4,64}$/.test(supportTicketId)) return { code: 'SUPPORT_TICKET_INVALID', message: 'supportTicketId is invalid' };
  const assigneeSub = typeof b.assigneeSub === 'string' && b.assigneeSub.trim() ? b.assigneeSub.trim() : null;
  if (assigneeSub && !SUB_RE.test(assigneeSub)) return { code: 'ASSIGNEE_INVALID', message: 'assigneeSub is invalid' };
  let dueAt: Date | null = null;
  if (b.dueAt != null && b.dueAt !== '') {
    dueAt = new Date(String(b.dueAt));
    if (Number.isNaN(dueAt.getTime())) return { code: 'DUE_AT_INVALID', message: 'dueAt must be an ISO date-time' };
  } else if (kind === 'ESCALATION') dueAt = new Date(now.getTime() + ESCALATION_SLA_HOURS[priority] * 3_600_000);
  return { orgRef, kind, category, title, priority, escalationLevel: kind === 'ESCALATION' ? 1 : 0, escalationReason, supportTicketId, assigneeSub, dueAt };
}

export interface TaskRowLike { status: string; kind: string; priority: string; escalationLevel: number; escalationReason: string | null; revision: number; closedAt: Date | null }
export interface TaskPatch { status?: CsTaskStatus; priority?: CsPriority; assigneeSub?: string | null; dueAt?: Date | null; kind?: 'ESCALATION'; escalationLevel?: number; escalationReason?: string; closedAt?: Date | null }

/**
 * Validates a patch against the current row: `revision` must match (optimistic concurrency), status moves follow CS_TRANSITIONS, `escalate: true` raises the
 * tier by one (a task becomes an escalation at tier 1; never above CS_MAX_ESCALATION_LEVEL; never lowered).
 */
export function planTaskPatch(row: TaskRowLike, b: Record<string, unknown>, now: Date): { patch: TaskPatch; events: string[] } | TaskInputError & { status?: number } {
  if (typeof b.revision !== 'number' || b.revision !== row.revision) return { code: 'REVISION_CONFLICT', message: 'The task changed since you loaded it; reload and retry', status: 409 };
  const patch: TaskPatch = {}; const events: string[] = [];
  if (b.status !== undefined) {
    const to = oneOf(CS_TASK_STATUSES, b.status);
    if (!to) return { code: 'STATUS_INVALID', message: `status must be one of ${CS_TASK_STATUSES.join(', ')}` };
    if (to !== row.status) {
      if (!canTransition(row.status, to)) return { code: 'ILLEGAL_TRANSITION', message: `A task cannot move from ${row.status} to ${to}`, status: 409 };
      patch.status = to; patch.closedAt = to === 'DONE' || to === 'CANCELLED' ? now : null; events.push(`status:${row.status}->${to}`);
    }
  }
  if (b.priority !== undefined) {
    const p = oneOf(CS_PRIORITIES, b.priority);
    if (!p) return { code: 'PRIORITY_INVALID', message: 'priority must be LOW, NORMAL, HIGH or URGENT' };
    if (p !== row.priority) { patch.priority = p; events.push(`priority:${row.priority}->${p}`); }
  }
  if (b.assigneeSub !== undefined) {
    const a = b.assigneeSub === null || b.assigneeSub === '' ? null : typeof b.assigneeSub === 'string' ? b.assigneeSub.trim() : undefined;
    if (a === undefined || (a !== null && !SUB_RE.test(a))) return { code: 'ASSIGNEE_INVALID', message: 'assigneeSub is invalid' };
    patch.assigneeSub = a; events.push('assignee');
  }
  if (b.dueAt !== undefined) {
    if (b.dueAt === null || b.dueAt === '') patch.dueAt = null;
    else {
      const d = new Date(String(b.dueAt));
      if (Number.isNaN(d.getTime())) return { code: 'DUE_AT_INVALID', message: 'dueAt must be an ISO date-time' };
      patch.dueAt = d;
    }
    events.push('due');
  }
  if (b.escalate === true) {
    const closed = (patch.status ?? row.status) === 'DONE' || (patch.status ?? row.status) === 'CANCELLED';
    if (closed) return { code: 'ESCALATE_CLOSED', message: 'Reopen the task before escalating it', status: 409 };
    if (row.escalationLevel >= CS_MAX_ESCALATION_LEVEL) return { code: 'ESCALATION_MAX', message: `Already at tier ${CS_MAX_ESCALATION_LEVEL}`, status: 409 };
    const reason = oneOf(CS_ESCALATION_REASONS, b.escalationReason) ?? row.escalationReason;
    if (!reason) return { code: 'ESCALATION_REASON_REQUIRED', message: `escalationReason must be one of ${CS_ESCALATION_REASONS.join(', ')}` };
    patch.kind = 'ESCALATION'; patch.escalationLevel = row.escalationLevel + 1; patch.escalationReason = reason;
    events.push(`escalate:${row.escalationLevel}->${row.escalationLevel + 1}`);
  }
  if (!events.length) return { code: 'NOTHING_TO_CHANGE', message: 'No change requested' };
  return { patch, events };
}

export const isOverdue = (t: { status: string; dueAt: Date | null }, now: Date): boolean => CS_OPEN_STATUSES.includes(t.status as CsTaskStatus) && !!t.dueAt && t.dueAt.getTime() < now.getTime();

/** Per-organisation task counters for the indicators. */
export function taskCounters(tasks: ReadonlyArray<{ kind: string; status: string; priority: string; dueAt: Date | null }>, now: Date) {
  const open = tasks.filter((t) => CS_OPEN_STATUSES.includes(t.status as CsTaskStatus));
  const esc = open.filter((t) => t.kind === 'ESCALATION');
  return {
    openTasks: open.filter((t) => t.kind === 'TASK').length,
    openEscalations: esc.length,
    highEscalations: esc.filter((t) => t.priority === 'HIGH' || t.priority === 'URGENT').length,
    overdue: open.filter((t) => isOverdue(t, now)).length,
  };
}

// ── account (ownership + CS-recorded dates) ──

export interface AccountPatch { ownerSub?: string | null; renewalDueAt?: Date | null; trialEndsAt?: Date | null }
export function parseAccountPatch(b: Record<string, unknown>, currentRevision: number | null): { patch: AccountPatch } | TaskInputError & { status?: number } {
  const expected = currentRevision ?? 0;
  if (currentRevision !== null && b.revision !== expected) return { code: 'REVISION_CONFLICT', message: 'The account changed since you loaded it; reload and retry', status: 409 };
  const patch: AccountPatch = {};
  if (b.ownerSub !== undefined) {
    const o = b.ownerSub === null || b.ownerSub === '' ? null : typeof b.ownerSub === 'string' ? b.ownerSub.trim() : undefined;
    if (o === undefined || (o !== null && !SUB_RE.test(o))) return { code: 'OWNER_INVALID', message: 'ownerSub is invalid' };
    patch.ownerSub = o;
  }
  for (const k of ['renewalDueAt', 'trialEndsAt'] as const) {
    if (b[k] === undefined) continue;
    if (b[k] === null || b[k] === '') { patch[k] = null; continue; }
    const d = new Date(String(b[k]));
    if (Number.isNaN(d.getTime())) return { code: 'DATE_INVALID', message: `${k} must be an ISO date` };
    patch[k] = d;
  }
  if (!Object.keys(patch).length) return { code: 'NOTHING_TO_CHANGE', message: 'No change requested' };
  return { patch };
}

// ── reports ──

export const CS_REPORT_KINDS = ['portfolio', 'renewals', 'escalations', 'onboarding', 'adoption'] as const;
export type CsReportKind = (typeof CS_REPORT_KINDS)[number];

export interface ReportTask { id: string; orgRef: string; kind: string; status: string; priority: string; escalationLevel: number; escalationReason: string | null; assigneeSub: string | null; dueAt: Date | null; createdAt: Date }

export function buildReport(kind: CsReportKind, i: { rows: readonly CsOrgRow[]; facts: readonly CsOrgFacts[]; tasks: readonly ReportTask[]; now: Date; callerSub: string; t?: CsThresholds }) {
  const t = i.t ?? CS_THRESHOLDS; const now = i.now;
  if (kind === 'portfolio') {
    const byOwner: Record<string, number> = {}; const byProduct: Record<string, number> = {};
    for (const r of i.rows) { const o = r.ownerSub ?? 'UNASSIGNED'; byOwner[o] = (byOwner[o] ?? 0) + 1; const p = r.product ?? 'UNKNOWN'; byProduct[p] = (byProduct[p] ?? 0) + 1; }
    const redByIndicator = Object.fromEntries(INDICATOR_KEYS.map((k) => [k, i.rows.filter((r) => r.indicators[k] === 'RED').length]));
    return {
      kind, summary: { ...portfolioSummary(i.rows, i.callerSub, t), byOwner, byProduct, redByIndicator },
      columns: ['orgRef', 'name', 'product', 'market', 'ownerSub', 'health', 'onboardingPct', 'milestones', 'bookingsInWindow', 'openTasks', 'openEscalations', 'overdue'],
      rows: i.rows.map((r) => ({ orgRef: r.orgRef, name: r.name, product: r.product, market: r.market, ownerSub: r.ownerSub, health: r.health, onboardingPct: r.onboardingPct, milestones: `${r.milestonesReached}/${r.milestonesTotal}`, bookingsInWindow: r.bookingsInWindow, openTasks: r.openTasks, openEscalations: r.openEscalations, overdue: r.overdue })),
    };
  }
  if (kind === 'renewals') {
    const inHorizon = (d: number | null) => d !== null && d <= t.reportHorizonDays;
    const rows = i.rows.filter((r) => inHorizon(r.daysToRenewal) || inHorizon(r.daysToTrialEnd))
      .map((r) => ({ orgRef: r.orgRef, name: r.name, ownerSub: r.ownerSub, health: r.health, renewalDueAt: r.renewalDueAt, daysToRenewal: r.daysToRenewal, trialEndsAt: r.trialEndsAt, daysToTrialEnd: r.daysToTrialEnd }))
      .sort((a, b) => Math.min(a.daysToRenewal ?? 1e9, a.daysToTrialEnd ?? 1e9) - Math.min(b.daysToRenewal ?? 1e9, b.daysToTrialEnd ?? 1e9) || a.orgRef.localeCompare(b.orgRef));
    const bucket = (d: number | null) => (d === null ? null : d < 0 ? 'past' : d <= 30 ? 'd30' : d <= 60 ? 'd60' : d <= 90 ? 'd90' : null);
    const count = (key: 'daysToRenewal' | 'daysToTrialEnd') => { const o = { past: 0, d30: 0, d60: 0, d90: 0 }; for (const r of rows) { const b = bucket(r[key]); if (b) o[b]++; } return o; };
    return {
      kind, horizonDays: t.reportHorizonDays, datesSource: 'CS_RECORDED', billing: { state: 'needs_domain_api', owner: 'product' },
      summary: { renewals: count('daysToRenewal'), trials: count('daysToTrialEnd') },
      columns: ['orgRef', 'name', 'ownerSub', 'health', 'renewalDueAt', 'daysToRenewal', 'trialEndsAt', 'daysToTrialEnd'], rows,
    };
  }
  if (kind === 'escalations') {
    const open = i.tasks.filter((x) => x.kind === 'ESCALATION' && CS_OPEN_STATUSES.includes(x.status as CsTaskStatus));
    const ages = open.map((x) => Math.floor((now.getTime() - x.createdAt.getTime()) / 3_600_000)).sort((a, b) => a - b);
    const median = ages.length ? (ages.length % 2 ? ages[(ages.length - 1) / 2]! : Math.floor((ages[ages.length / 2 - 1]! + ages[ages.length / 2]!) / 2)) : null;
    const byPriority = Object.fromEntries(CS_PRIORITIES.map((p) => [p, open.filter((x) => x.priority === p).length]));
    const byLevel = Object.fromEntries([1, 2, 3].map((l) => [String(l), open.filter((x) => x.escalationLevel === l).length]));
    const byReason = Object.fromEntries(CS_ESCALATION_REASONS.map((r) => [r, open.filter((x) => x.escalationReason === r).length]));
    return {
      kind, summary: { open: open.length, overdue: open.filter((x) => isOverdue(x, now)).length, medianAgeHours: median, byPriority, byLevel, byReason },
      columns: ['id', 'orgRef', 'priority', 'escalationLevel', 'escalationReason', 'status', 'assigneeSub', 'dueAt', 'overdue', 'ageHours'],
      rows: open.map((x) => ({ id: x.id, orgRef: x.orgRef, priority: x.priority, escalationLevel: x.escalationLevel, escalationReason: x.escalationReason, status: x.status, assigneeSub: x.assigneeSub, dueAt: x.dueAt?.toISOString() ?? null, overdue: isOverdue(x, now), ageHours: Math.floor((now.getTime() - x.createdAt.getTime()) / 3_600_000) }))
        .sort((a, b) => Number(b.overdue) - Number(a.overdue) || CS_PRIORITIES.indexOf(b.priority as CsPriority) - CS_PRIORITIES.indexOf(a.priority as CsPriority) || b.ageHours - a.ageHours),
    };
  }
  const funnel: Record<string, number> = {};
  const applicable: Record<string, number> = {};
  const stalled: Array<{ orgRef: string; name: string | null; stage: string; daysSinceActivity: number | null; onboardingPct: number | null }> = [];
  for (const f of i.facts) {
    for (const m of milestonesFor(f)) {
      if (m.applicable) applicable[m.key] = (applicable[m.key] ?? 0) + 1;
      if (m.reached) funnel[m.key] = (funnel[m.key] ?? 0) + 1;
    }
    const ob = onboardingProgress(f, now);
    if (f.application && !ACTIVATED.includes(f.application.status) && !TERMINAL_APP.includes(f.application.status) && (ob.daysSinceActivity ?? 0) > t.staleActivityDays) {
      stalled.push({ orgRef: f.orgRef, name: f.name, stage: ob.stage, daysSinceActivity: ob.daysSinceActivity, onboardingPct: ob.pct });
    }
  }
  stalled.sort((a, b) => (b.daysSinceActivity ?? 0) - (a.daysSinceActivity ?? 0) || a.orgRef.localeCompare(b.orgRef));
  return {
    kind, summary: { organisations: i.facts.length, funnel, applicable, stalled: stalled.length, staleActivityDays: t.staleActivityDays },
    columns: ['orgRef', 'name', 'stage', 'daysSinceActivity', 'onboardingPct'], rows: stalled,
  };
}

/** RFC 4180 CSV with a UTF-8 BOM (Arabic names open correctly in spreadsheets). Cells starting with = + - @ are prefixed to stop formula injection. */
export function toCsv(columns: readonly string[], rows: ReadonlyArray<Record<string, unknown>>): string {
  const cell = (v: unknown) => {
    let s = v === null || v === undefined ? '' : typeof v === 'object' ? JSON.stringify(v) : String(v);
    if (typeof v === 'string' && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
    return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
  };
  return `\ufeff${[columns.join(','), ...rows.map((r) => columns.map((c) => cell(r[c])).join(','))].join('\r\n')}\r\n`;
}
