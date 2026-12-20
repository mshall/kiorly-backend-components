/**
 * R11-05 — Authoritative automation facts for provider follow-ups.
 *
 * Trust boundary: client-supplied `facts` are NEVER operational truth for execution.
 * Simulation may accept synthetic facts and MUST NOT create durable side effects.
 * Execution loads SoR facts server-side (Subscription / Billing / ActivitySignalPort /
 * CS / CRM prospect / product-adoption projections already in-repo).
 *
 * R11-09: the durable scheduler reuses `loadAuthoritativeFollowupFacts` and
 * revalidates at fire time. Approve/execute already revalidates now.
 */

import type { ActivitySignalAvailability } from './activity-signal-contract';
import type { BillingSubscriptionProjection, BillingSubscriptionStatus } from './billing-read-contracts';
import type { CsOrgFacts } from './control-center-customer-success';
import type { FollowupEvalFacts, FollowupTriggerKind } from './provider-followup';
import { triggerMatches } from './provider-followup';

export const FOLLOWUP_EVAL_MODES = ['simulation', 'execution'] as const;
export type FollowupEvalMode = (typeof FOLLOWUP_EVAL_MODES)[number];

/** Scheduler + approve/execute all revalidate via loadAuthoritativeFollowupFacts. */
export const FOLLOWUP_SCHEDULER_REVALIDATE_RESIDUAL =
  'R11-09 durable scheduler revalidates authoritative facts at fire time via loadAuthoritativeFollowupFacts';

export type FollowupFactProvenanceSource =
  | 'CLIENT_SYNTHETIC'
  | 'CUSTOMER_SUCCESS'
  | 'BILLING_SUBSCRIPTION_PROJECTION'
  | 'ACTIVITY_SIGNAL_PORT'
  | 'GROWTH_PROVIDER_PROSPECT'
  | 'PRODUCT_ADOPTION_PROJECTION'
  | 'SUPPORT_COUNTERS'
  | 'PROVIDER_APPLICATION_CREDENTIALS'
  | 'PROVIDER_OPS_SLA'
  | 'UNAVAILABLE';

export interface FollowupFactsProvenance {
  mode: FollowupEvalMode;
  basis: 'CLIENT_SYNTHETIC' | 'AUTHORITATIVE_SOR';
  sources: FollowupFactProvenanceSource[];
  loadedAt: string;
  targetRef: string;
  targetKind: 'ORG' | 'PROSPECT';
  targetMarket: string | null;
  ruleRevisionChecked: boolean;
  clientFactsIgnored: boolean;
  schedulerResidual: typeof FOLLOWUP_SCHEDULER_REVALIDATE_RESIDUAL;
}

export function parseFollowupEvalMode(raw: unknown): FollowupEvalMode {
  const v = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (v === 'simulation' || v === 'simulate' || v === 'sim') return 'simulation';
  return 'execution';
}

/** Execution must never trust client body facts — strip to empty. */
export function stripClientFactsForExecution(_client: unknown): FollowupEvalFacts {
  return {};
}

const PAYING_STATUSES = new Set<BillingSubscriptionStatus>([
  'ACTIVE',
  'PAST_DUE',
  'GRACE',
  'READ_ONLY',
]);

const ACTIVATED_APP = new Set(['ACTIVATED', 'RESTRICTED']);

export interface AuthoritativeOrgFactInput {
  cs: CsOrgFacts;
  billing: BillingSubscriptionProjection | null;
  billingAvailable: boolean;
  activity: ActivitySignalAvailability;
  now?: Date;
}

export interface AuthoritativeProspectFactInput {
  prospect: {
    id: string;
    market: string;
    stage: string;
    demoAt: Date | string | null;
    updatedAt: Date | string;
    registrationState?: string | null;
    migrationAssessmentStatus?: string | null;
    reEngagedAt?: Date | string | null;
    createdAt?: Date | string | null;
  };
}

/** Map CS + billing + activity SoRs into follow-up eval facts (never invents timestamps). */
export function mapOrgSourcesToFollowupFacts(input: AuthoritativeOrgFactInput): {
  facts: FollowupEvalFacts;
  sources: FollowupFactProvenanceSource[];
} {
  const sources = new Set<FollowupFactProvenanceSource>(['CUSTOMER_SUCCESS']);
  const f = input.cs;
  const app = f.application;
  const registrationComplete = !!app && ACTIVATED_APP.has(app.status);

  const firstUsageAt =
    f.firstBookingAt ?? f.firstVerticalBookingAt ?? f.firstIntegrationEventAt ?? null;
  if (firstUsageAt || f.bookingsInWindow > 0 || f.verticalBookingsInWindow > 0 || f.integrationEventsInWindow > 0) {
    sources.add('PRODUCT_ADOPTION_PROJECTION');
  }
  if (f.support.open > 0 || f.support.high > 0) sources.add('SUPPORT_COUNTERS');

  let trialEndsAt: string | null = f.account?.trialEndsAt ?? null;
  let renewalDueAt: string | null = f.account?.renewalDueAt ?? null;
  let paying = false;
  let failedPaymentAt: string | null = null;

  if (input.billingAvailable) {
    sources.add('BILLING_SUBSCRIPTION_PROJECTION');
    if (input.billing) {
      const status = input.billing.subscriptionStatus;
      paying = PAYING_STATUSES.has(status);
      if (input.billing.trialEndsAt) trialEndsAt = input.billing.trialEndsAt;
      if (input.billing.renewalAt) renewalDueAt = input.billing.renewalAt;
      if (status === 'PAST_DUE') {
        failedPaymentAt = input.billing.asOf ?? input.billing.effectiveAt ?? new Date().toISOString();
      }
    }
  } else {
    sources.add('UNAVAILABLE');
  }

  let activityAvailable = false;
  let lastMeaningfulUsageAt: string | null = null;
  sources.add('ACTIVITY_SIGNAL_PORT');
  if (input.activity.status === 'AVAILABLE') {
    activityAvailable = true;
    lastMeaningfulUsageAt = input.activity.signal.lastMeaningfulUsageAt;
  } else {
    activityAvailable = false;
    lastMeaningfulUsageAt = null;
  }

  return {
    facts: {
      registrationComplete,
      trialEndsAt,
      firstUsageAt,
      paying,
      lastMeaningfulUsageAt,
      renewalDueAt,
      failedPaymentAt,
      activityAvailable,
      activatedAt: f.application?.activatedAt ?? null,
      liveAt: f.connection?.liveAt ?? null,
      createdAt: f.application?.createdAt ?? null,
    },
    sources: [...sources],
  };
}

/** Map Growth CRM prospect SoR into follow-up eval facts. */
export function mapProspectToFollowupFacts(input: AuthoritativeProspectFactInput): {
  facts: FollowupEvalFacts;
  sources: FollowupFactProvenanceSource[];
} {
  const p = input.prospect;
  const demoAt =
    p.demoAt == null ? null : typeof p.demoAt === 'string' ? p.demoAt : p.demoAt.toISOString();
  const prospectUpdatedAt =
    typeof p.updatedAt === 'string' ? p.updatedAt : p.updatedAt.toISOString();
  const reEngagedAt =
    p.reEngagedAt == null ? null : typeof p.reEngagedAt === 'string' ? p.reEngagedAt : p.reEngagedAt.toISOString();
  const createdAt =
    p.createdAt == null ? null : typeof p.createdAt === 'string' ? p.createdAt : p.createdAt.toISOString();
  const stage = (p.stage ?? '').toUpperCase();
  // Stages that imply the scheduled demo occurred (not a no-show).
  const AFTER_DEMO = new Set([
    'PROPOSAL',
    'OFFER',
    'MIGRATION_ASSESSMENT',
    'CONVERTING',
    'CONVERTED',
    'ONBOARDING_HANDOFF',
    'REGISTERING',
    'REGISTERED',
    'ONBOARDING',
    'ACTIVATED',
  ]);
  const demoCompleted = AFTER_DEMO.has(stage);

  return {
    facts: {
      demoAt,
      demoCompleted,
      prospectStage: stage || null,
      prospectUpdatedAt,
      registrationComplete: (p.registrationState ?? '').toUpperCase() === 'VERIFIED_PROVIDER',
      migrationAssessmentStatus: p.migrationAssessmentStatus ?? null,
      reEngagedAt,
      createdAt,
    },
    sources: ['GROWTH_PROVIDER_PROSPECT'],
  };
}

export function buildSimulationProvenance(opts: {
  targetRef: string;
  targetKind: 'ORG' | 'PROSPECT';
  targetMarket?: string | null;
  now?: Date;
}): FollowupFactsProvenance {
  return {
    mode: 'simulation',
    basis: 'CLIENT_SYNTHETIC',
    sources: ['CLIENT_SYNTHETIC'],
    loadedAt: (opts.now ?? new Date()).toISOString(),
    targetRef: opts.targetRef,
    targetKind: opts.targetKind,
    targetMarket: opts.targetMarket ?? null,
    ruleRevisionChecked: false,
    clientFactsIgnored: false,
    schedulerResidual: FOLLOWUP_SCHEDULER_REVALIDATE_RESIDUAL,
  };
}

export function buildExecutionProvenance(opts: {
  targetRef: string;
  targetKind: 'ORG' | 'PROSPECT';
  targetMarket: string | null;
  sources: FollowupFactProvenanceSource[];
  now?: Date;
}): FollowupFactsProvenance {
  return {
    mode: 'execution',
    basis: 'AUTHORITATIVE_SOR',
    sources: opts.sources.length ? opts.sources : ['UNAVAILABLE'],
    loadedAt: (opts.now ?? new Date()).toISOString(),
    targetRef: opts.targetRef,
    targetKind: opts.targetKind,
    targetMarket: opts.targetMarket,
    ruleRevisionChecked: true,
    clientFactsIgnored: true,
    schedulerResidual: FOLLOWUP_SCHEDULER_REVALIDATE_RESIDUAL,
  };
}

/**
 * Re-check that a trigger still matches authoritative facts (approve / delayed fire).
 * Returns skip reason when stale.
 */
export function revalidateTriggerAgainstFacts(
  triggerKind: FollowupTriggerKind,
  facts: FollowupEvalFacts,
  conditions: Record<string, unknown>,
  now: Date = new Date(),
): { ok: true; reason: string } | { ok: false; reason: string } {
  const match = triggerMatches(triggerKind, facts, now, conditions);
  return match.match ? { ok: true, reason: match.reason } : { ok: false, reason: match.reason || 'FACTS_STALE' };
}

/** Coerce unknown body.facts into FollowupEvalFacts for simulation only. */
export function coerceClientFacts(raw: unknown): FollowupEvalFacts {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const o = raw as Record<string, unknown>;
  const str = (v: unknown): string | null | undefined => {
    if (v === null) return null;
    if (typeof v === 'string') return v;
    return undefined;
  };
  const bool = (v: unknown): boolean | undefined => (typeof v === 'boolean' ? v : undefined);
  return {
    registrationComplete: bool(o.registrationComplete),
    trialEndsAt: str(o.trialEndsAt),
    firstUsageAt: str(o.firstUsageAt),
    paying: bool(o.paying),
    lastMeaningfulUsageAt: str(o.lastMeaningfulUsageAt),
    renewalDueAt: str(o.renewalDueAt),
    failedPaymentAt: str(o.failedPaymentAt),
    demoAt: str(o.demoAt),
    demoCompleted: bool(o.demoCompleted),
    prospectStage: str(o.prospectStage),
    prospectUpdatedAt: str(o.prospectUpdatedAt),
    activityAvailable: bool(o.activityAvailable),
    activatedAt: str(o.activatedAt),
    liveAt: str(o.liveAt),
    createdAt: str(o.createdAt),
    credentialExpiresOn: str(o.credentialExpiresOn),
    credentialFactsAvailable: bool(o.credentialFactsAvailable),
    supportSlaBreached: bool(o.supportSlaBreached),
    supportSlaAvailable: bool(o.supportSlaAvailable),
    migrationAssessmentStatus: str(o.migrationAssessmentStatus),
    reEngagedAt: str(o.reEngagedAt),
  };
}

/** Earliest VERIFIED credential expiry on an application record; null when none recorded. */
export function earliestCredentialExpiry(record: unknown): string | null {
  if (!record || typeof record !== 'object') return null;
  const tasks = (record as { tasks?: Record<string, { status?: string; expiresOn?: string }> }).tasks;
  if (!tasks || typeof tasks !== 'object') return null;
  let earliest: string | null = null;
  for (const t of Object.values(tasks)) {
    if (!t || t.status !== 'VERIFIED' || typeof t.expiresOn !== 'string' || !t.expiresOn) continue;
    if (!earliest || t.expiresOn < earliest) earliest = t.expiresOn;
  }
  return earliest;
}
