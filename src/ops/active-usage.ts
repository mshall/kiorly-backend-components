/**
 * D-65 — Kiorly canonical, versioned active-usage definition
 * (APPROVED_POLICY_DIRECTION 19 Dec 2026 — implementable definitions).
 *
 * ONE deterministic definition of active usage per vertical. Pure rules: no Nest, no Prisma, no clock
 * reads (`now` is passed in), no randomness. Any change to a completion event, completion status,
 * window or exclusion rule MUST publish a new ACTIVE_USAGE_DEFINITION_VERSION.
 *
 * Binding policy: active usage is a COMPLETED business transaction of the vertical, never a booking,
 * a hold, a confirmed appointment, an inbound message or a sign-in:
 *
 *   vertical   | active usage = completed…
 *   -----------+------------------------------------------------------------------
 *   CLINIC     | clinical encounter
 *   DENTAL     | treatment or procedure
 *   PHARMACY   | sale
 *   LAB        | laboratory service
 *   RADIOLOGY  | examination
 *   NURSE      | care visit
 *
 * An organisation is active in a window only when it has at least one countable completion event of
 * its own vertical inside that trailing window. The applicable windows are 7, 30 and 90 days; the
 * window is explicitly `[now - days, now]`, BOTH ends inclusive (an event exactly `days` ago still
 * counts, matching the existing `gte` queries), and any event after `now` is never counted.
 *
 * Excluded (never active usage):
 *  - synthetic data: per-row synthetic/test/demo flag OR organisation-level synthetic flag
 *    (`isSyntheticUsageOrg`; seeded/demo/test/fixture organisations);
 *  - cancelled transactions: explicit cancellation flag or a cancelled/voided/reversed/refunded/
 *    rejected/expired/no-show status;
 *  - automated events: explicit automated/system-actor flag, or infrastructure kinds already rejected
 *    by the R10-02 activity-signal contract (TOKEN_REFRESH, HEALTH, POLL, HEARTBEAT, M2M, PROBE …);
 *  - mere authentication: login / session / token event kinds or an explicit auth-only flag.
 *  - anything that is not the vertical's completion event with its completion status (confirmed
 *    bookings, holds, paid-only orders, processed inbound messages, etc.).
 *
 * Missing or unusable evidence fails closed: the count is 0 and `active` is false. No proxy counters
 * are accepted as completion evidence.
 */

import { isMeaningfulUsageEventKind } from './activity-signal-contract';

export const ACTIVE_USAGE_DEFINITION_VERSION = '2026-12-19.v1' as const;

export const ACTIVE_USAGE_VERTICALS = ['CLINIC', 'DENTAL', 'PHARMACY', 'LAB', 'RADIOLOGY', 'NURSE'] as const;
export type ActiveUsageVertical = (typeof ACTIVE_USAGE_VERTICALS)[number];

export const ACTIVE_USAGE_WINDOW_DAYS = [7, 30, 90] as const;
export type ActiveUsageWindowDays = (typeof ACTIVE_USAGE_WINDOW_DAYS)[number];

const DAY_MS = 86_400_000;

export type ActiveUsageCompletionEvent =
  | 'CLINICAL_ENCOUNTER_COMPLETED'
  | 'DENTAL_TREATMENT_OR_PROCEDURE_COMPLETED'
  | 'PHARMACY_SALE_COMPLETED'
  | 'LAB_SERVICE_COMPLETED'
  | 'RADIOLOGY_EXAMINATION_COMPLETED'
  | 'NURSING_CARE_VISIT_COMPLETED';

export interface ActiveUsageVerticalDefinition {
  vertical: ActiveUsageVertical;
  /** D-65 wording of the completing unit of work. */
  unit: string;
  /** The ONE canonical completion event that proves active usage for this vertical. */
  completionEvent: ActiveUsageCompletionEvent;
  /** Source-of-record completion statuses that prove the completion (normalised uppercase). */
  completionStatuses: readonly string[];
  /** Source event-type aliases that mean exactly the same completion event (existing partner adoption kinds). */
  completionEventAliases: readonly string[];
  /** The system of record the completion must come from; proxy counters are not accepted. */
  source: string;
  rule: string;
}

export const ACTIVE_USAGE_DEFINITIONS: readonly ActiveUsageVerticalDefinition[] = [
  {
    vertical: 'CLINIC',
    unit: 'completed clinical encounter',
    completionEvent: 'CLINICAL_ENCOUNTER_COMPLETED',
    completionStatuses: ['COMPLETED'],
    completionEventAliases: ['CLINIC_COMPLETED_VISIT'],
    source: 'Clinic system of record: a completed clinical encounter (marketplace-connected evidence: BookingIntent status COMPLETED at its terminal time)',
    rule: 'at least one completed clinical encounter in the window; confirmed/checked-in bookings, holds, no-shows and cancellations are excluded',
  },
  {
    vertical: 'DENTAL',
    unit: 'completed treatment or procedure',
    completionEvent: 'DENTAL_TREATMENT_OR_PROCEDURE_COMPLETED',
    completionStatuses: ['COMPLETED'],
    completionEventAliases: ['DENTAL_VISIT_COMPLETED'],
    source: 'Dental system of record: a completed treatment or procedure row',
    rule: 'at least one completed dental treatment or procedure in the window; confirmed appointments and holds are excluded',
  },
  {
    vertical: 'PHARMACY',
    unit: 'completed sale',
    completionEvent: 'PHARMACY_SALE_COMPLETED',
    completionStatuses: ['DISPENSED'],
    completionEventAliases: ['PHARMACY_DISPENSE_OR_SALE'],
    source: 'Pharmacy system of record: a completed sale / dispensed order (marketplace-connected evidence: PharmacyOrder status DISPENSED at dispensedAt)',
    rule: 'at least one completed sale (DISPENSED) in the window; paid/submitted/ready/in-transit, partially fulfilled, rejected and cancelled orders are excluded',
  },
  {
    vertical: 'LAB',
    unit: 'completed laboratory service',
    completionEvent: 'LAB_SERVICE_COMPLETED',
    completionStatuses: ['RESULT_RELEASED'],
    completionEventAliases: ['LAB_RESULT_RELEASED'],
    source: 'Laboratory system of record: a completed laboratory service with the result released (marketplace-connected evidence: LabBooking status RESULT_RELEASED)',
    rule: 'at least one completed laboratory service (result released) in the window; paid/submitted/collected bookings, rejections and cancellations are excluded',
  },
  {
    vertical: 'RADIOLOGY',
    unit: 'completed examination',
    completionEvent: 'RADIOLOGY_EXAMINATION_COMPLETED',
    completionStatuses: ['REPORT_RELEASED'],
    completionEventAliases: ['RADIOLOGY_STUDY_COMPLETED'],
    source: 'Radiology system of record: a completed examination with the report released (marketplace-connected evidence: ImagingBooking status REPORT_RELEASED)',
    rule: 'at least one completed examination in the window; confirmed bookings and cancellations are excluded',
  },
  {
    vertical: 'NURSE',
    unit: 'completed care visit',
    completionEvent: 'NURSING_CARE_VISIT_COMPLETED',
    completionStatuses: ['COMPLETED'],
    completionEventAliases: ['NURSE_COMPLETED_VISIT'],
    source: 'Nursing system of record: a completed care visit (marketplace-connected evidence: completed home-visit / care-plan visit)',
    rule: 'at least one completed care visit in the window; confirmed bookings, holds and cancellations are excluded',
  },
] as const;

const BY_VERTICAL: Readonly<Record<ActiveUsageVertical, ActiveUsageVerticalDefinition>> = Object.fromEntries(
  ACTIVE_USAGE_DEFINITIONS.map((d) => [d.vertical, d]),
) as Record<ActiveUsageVertical, ActiveUsageVerticalDefinition>;

/** Map raw vertical aliases (PartnerConnection.kind / application vertical) onto the six D-65 verticals. */
export function normalizeActiveUsageVertical(raw: string | null | undefined): ActiveUsageVertical | null {
  if (!raw) return null;
  const u = raw.trim().toUpperCase().replace(/[-\s]+/g, '_');
  if (u === 'NURSING' || u === 'HOME_NURSING' || u === 'LAB_NURSE') return 'NURSE';
  return (ACTIVE_USAGE_VERTICALS as readonly string[]).includes(u) ? (u as ActiveUsageVertical) : null;
}

export function isActiveUsageVertical(v: unknown): v is ActiveUsageVertical {
  return typeof v === 'string' && (ACTIVE_USAGE_VERTICALS as readonly string[]).includes(v);
}

export function isActiveUsageWindowDays(v: unknown): v is ActiveUsageWindowDays {
  return typeof v === 'number' && (ACTIVE_USAGE_WINDOW_DAYS as readonly number[]).includes(v);
}

export function activeUsageDefinitionFor(vertical: string | null | undefined): ActiveUsageVerticalDefinition | null {
  const v = normalizeActiveUsageVertical(vertical);
  return v ? BY_VERTICAL[v] : null;
}

/** The single completion event that counts as active usage for a vertical (null for an unknown vertical). */
export function activeUsageCompletionEventFor(vertical: string | null | undefined): ActiveUsageCompletionEvent | null {
  return activeUsageDefinitionFor(vertical)?.completionEvent ?? null;
}

const norm = (v: unknown): string =>
  typeof v === 'string' ? v.trim().toUpperCase().replace(/[\s-]+/g, '_') : '';

/** Mere authentication / session vocabulary — never active usage. */
export const AUTHENTICATION_EVENT_TYPES: readonly string[] = [
  'LOGIN', 'LOGOUT', 'SIGN_IN', 'SIGNIN', 'SIGN_OUT', 'SIGNOUT',
  'AUTH', 'AUTHENTICATION', 'AUTHENTICATED', 'AUTHENTICATE', 'AUTH_SUCCESS',
  'SESSION', 'SESSION_CREATED', 'SESSION_STARTED', 'SESSION_REFRESH', 'SESSION_REFRESHED', 'SESSION_ENDED',
  'TOKEN_REFRESH', 'REFRESH', 'REFRESH_TOKEN', 'TOKEN_ISSUED', 'TOKEN_GRANTED',
  'PASSWORD_RESET', 'MFA_VERIFIED', 'MFA_CHALLENGE', 'OAUTH_CALLBACK', 'SSO_LOGIN',
] as const;
const AUTH_TYPES = new Set(AUTHENTICATION_EVENT_TYPES.map(norm));

/** Cancelled / voided / reversed / refunded transaction statuses — never active usage. */
export const ACTIVE_USAGE_CANCELLED_STATUSES: readonly string[] = [
  'CANCELLED', 'CANCELED', 'VOID', 'VOIDED', 'REVERSED', 'REFUNDED', 'REJECTED', 'EXPIRED',
  'NO_SHOW', 'ABANDONED', 'FAILED', 'DECLINED', 'CHARGEBACK',
] as const;
const CANCELLED_STATUSES = new Set(ACTIVE_USAGE_CANCELLED_STATUSES.map(norm));

export const ACTIVE_USAGE_EXCLUSION_REASONS = [
  'SYNTHETIC_ORG',
  'SYNTHETIC_EVENT',
  'CANCELLED',
  'AUTOMATED',
  'AUTH_ONLY',
  'WRONG_VERTICAL',
  'INVALID',
  'OUT_OF_WINDOW',
  'NOT_COMPLETED',
  'DUPLICATE',
] as const;
export type ActiveUsageExclusionReason = (typeof ACTIVE_USAGE_EXCLUSION_REASONS)[number];

export type ActiveUsageExclusionCounts = Record<ActiveUsageExclusionReason, number>;

export function emptyActiveUsageExclusionCounts(): ActiveUsageExclusionCounts {
  const out = {} as ActiveUsageExclusionCounts;
  for (const r of ACTIVE_USAGE_EXCLUSION_REASONS) out[r] = 0;
  return out;
}

/**
 * One normalised usage row as supplied by a vertical's source adapter. The adapter must emit the
 * vertical's completion event/status only for a genuinely completed transaction of that vertical;
 * the flags are the source's honesty markers and fail closed when true.
 */
export interface ActiveUsageRecord {
  /** Stable source row id; when present, duplicate ids count once (deterministic dedupe). */
  id?: string | null;
  orgRef: string;
  /** Source vertical; aliases (NURSING / HOME_NURSING / LAB_NURSE) normalise to NURSE. */
  vertical: string | null | undefined;
  /** Completion event type: the vertical's canonical completion event or a documented alias. */
  eventType: string | null | undefined;
  /** Source row status (e.g. COMPLETED, DISPENSED, RESULT_RELEASED, REPORT_RELEASED). */
  status: string | null | undefined;
  /** When the completion happened. ISO-8601 string or Date. */
  occurredAt: string | Date | null | undefined;
  /** Per-row synthetic / test / demo marker. */
  isSynthetic?: boolean | null;
  /** The row was cancelled / voided / reversed / refunded. */
  isCancelled?: boolean | null;
  /** A system / automated actor produced the row (scheduler, bot, M2M, health probe). */
  isAutomated?: boolean | null;
  /** The row is only an authentication / session event. */
  isAuthenticationOnly?: boolean | null;
}

export interface ActiveUsageWindowBounds {
  windowDays: ActiveUsageWindowDays;
  startMs: number;
  endMs: number;
  start: string;
  end: string;
}

/** Trailing window `[now - days, now]` (both ends inclusive). Returns null for an unsupported window or invalid `now`. */
export function activeUsageWindowBounds(now: Date, windowDays: number): ActiveUsageWindowBounds | null {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) return null;
  if (!isActiveUsageWindowDays(windowDays)) return null;
  const endMs = now.getTime();
  const startMs = endMs - windowDays * DAY_MS;
  return {
    windowDays,
    startMs,
    endMs,
    start: new Date(startMs).toISOString(),
    end: new Date(endMs).toISOString(),
  };
}

function parseOccurredAt(v: string | Date | null | undefined): number | null {
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.getTime() : null;
  if (typeof v !== 'string' || !v.trim()) return null;
  const t = Date.parse(v);
  return Number.isFinite(t) ? t : null;
}

/**
 * First exclusion reason for one usage row, or null when the row is countable active usage.
 * Pure and order-stable; the window bounds come from `activeUsageWindowBounds`.
 */
export function activeUsageExclusionOf(
  record: ActiveUsageRecord,
  definition: ActiveUsageVerticalDefinition,
  bounds: Pick<ActiveUsageWindowBounds, 'startMs' | 'endMs'>,
  orgSynthetic = false,
): ActiveUsageExclusionReason | null {
  if (orgSynthetic) return 'SYNTHETIC_ORG';
  if (record.isSynthetic === true) return 'SYNTHETIC_EVENT';
  if (record.isCancelled === true || CANCELLED_STATUSES.has(norm(record.status))) return 'CANCELLED';
  if (record.isAuthenticationOnly === true) return 'AUTH_ONLY';

  const type = norm(record.eventType);
  if (AUTH_TYPES.has(type)) return 'AUTH_ONLY';
  if (record.isAutomated === true) return 'AUTOMATED';
  // R10-02: refresh / health / poll / M2M / probe traffic proves infrastructure liveness, not partner work.
  if (type && !isMeaningfulUsageEventKind(type)) return 'AUTOMATED';

  if (normalizeActiveUsageVertical(record.vertical) !== definition.vertical) return 'WRONG_VERTICAL';

  const at = parseOccurredAt(record.occurredAt);
  if (at === null) return 'INVALID';
  if (at < bounds.startMs || at > bounds.endMs) return 'OUT_OF_WINDOW';

  const completionTypes = [definition.completionEvent, ...definition.completionEventAliases].map(norm);
  if (!type || !completionTypes.includes(type)) return 'NOT_COMPLETED';
  const status = norm(record.status);
  if (!definition.completionStatuses.map(norm).includes(status)) return 'NOT_COMPLETED';
  return null;
}

export interface EvaluateActiveUsageInput {
  orgRef: string;
  vertical: ActiveUsageVertical;
  windowDays: ActiveUsageWindowDays;
  now: Date;
  events: readonly ActiveUsageRecord[];
  /** Organisation-level synthetic/test/demo flag (from the registry heuristic). */
  orgSynthetic?: boolean;
}

export interface ActiveUsageEvaluation {
  version: typeof ACTIVE_USAGE_DEFINITION_VERSION;
  orgRef: string;
  vertical: ActiveUsageVertical;
  /** The single completion event counted for this vertical. */
  completionEvent: ActiveUsageCompletionEvent;
  windowDays: ActiveUsageWindowDays;
  windowStart: string;
  windowEnd: string;
  /** True iff at least one countable completion event is inside the window. */
  active: boolean;
  /** Distinct countable completion events inside the window (deduplicated by source id when present). */
  count: number;
  /** Rows of this organisation examined (other organisations' rows are ignored, never counted). */
  examined: number;
  /** Rows rejected per reason (always every reason key, zero-filled). */
  excluded: ActiveUsageExclusionCounts;
}

/**
 * Deterministic per-organisation active-usage evaluation for one vertical and one window.
 * Input order never changes the result; duplicate source ids count once.
 */
export function evaluateActiveUsage(input: EvaluateActiveUsageInput): ActiveUsageEvaluation {
  const definition = BY_VERTICAL[input.vertical];
  const bounds = activeUsageWindowBounds(input.now, input.windowDays);
  if (!bounds) throw new RangeError('evaluateActiveUsage: unsupported window or invalid now');

  const excluded = emptyActiveUsageExclusionCounts();
  const seenIds = new Set<string>();
  let count = 0;
  let examined = 0;

  for (const record of input.events) {
    if (!record || record.orgRef !== input.orgRef) continue;
    examined++;
    const reason = activeUsageExclusionOf(record, definition, bounds, input.orgSynthetic === true);
    if (reason) {
      excluded[reason]++;
      continue;
    }
    const id = typeof record.id === 'string' && record.id.trim() ? record.id.trim() : null;
    if (id) {
      if (seenIds.has(id)) {
        excluded.DUPLICATE++;
        continue;
      }
      seenIds.add(id);
    }
    count++;
  }

  return {
    version: ACTIVE_USAGE_DEFINITION_VERSION,
    orgRef: input.orgRef,
    vertical: input.vertical,
    completionEvent: definition.completionEvent,
    windowDays: bounds.windowDays,
    windowStart: bounds.start,
    windowEnd: bounds.end,
    active: count > 0,
    count,
    examined,
    excluded,
  };
}

/** One organisation's raw inputs for the portfolio snapshot. */
export interface ActiveUsageOrgInput {
  orgRef: string;
  vertical: string | null | undefined;
  /** Organisation-level synthetic/test/demo flag. */
  syntheticOrg?: boolean;
  events?: readonly ActiveUsageRecord[];
}

export interface ActiveUsageVerticalWindowSummary {
  /** Organisations evaluated for this vertical in this window (synthetic organisations excluded). */
  orgs: number;
  /** Organisations with at least one countable completion event inside the window. */
  activeOrgs: number;
  /** Sum of distinct countable completion events across the active organisations. */
  qualifyingEvents: number;
}

export interface ActiveUsageWindowSummary {
  windowDays: ActiveUsageWindowDays;
  /** Organisations active in this window (sum across verticals; an organisation has one vertical). */
  activeOrgs: number;
  byVertical: Record<ActiveUsageVertical, ActiveUsageVerticalWindowSummary>;
}

export interface ActiveUsageSnapshot {
  version: typeof ACTIVE_USAGE_DEFINITION_VERSION;
  generatedAt: string;
  windows: ActiveUsageWindowSummary[];
  /** Organisations that could not be evaluated at all (never counted as active). */
  excludedOrgs: { unknownVertical: number; synthetic: number };
}

function emptyVerticalSummary(): Record<ActiveUsageVertical, ActiveUsageVerticalWindowSummary> {
  return Object.fromEntries(
    ACTIVE_USAGE_VERTICALS.map((v) => [v, { orgs: 0, activeOrgs: 0, qualifyingEvents: 0 }]),
  ) as Record<ActiveUsageVertical, ActiveUsageVerticalWindowSummary>;
}

/**
 * Portfolio-level D-65 active usage: active organisations per vertical for each of the 7, 30 and
 * 90-day windows. Deterministic and independent of organisation input order.
 */
export function buildActiveUsageSnapshot(
  orgs: readonly ActiveUsageOrgInput[],
  now: Date,
): ActiveUsageSnapshot {
  if (!(now instanceof Date) || !Number.isFinite(now.getTime())) throw new RangeError('buildActiveUsageSnapshot: invalid now');

  const excludedOrgs = { unknownVertical: 0, synthetic: 0 };
  const evaluable: Array<{ org: ActiveUsageOrgInput; vertical: ActiveUsageVertical }> = [];
  for (const org of orgs) {
    const vertical = normalizeActiveUsageVertical(org.vertical);
    if (!vertical) {
      excludedOrgs.unknownVertical++;
      continue;
    }
    if (org.syntheticOrg === true) {
      excludedOrgs.synthetic++;
      continue;
    }
    evaluable.push({ org, vertical });
  }

  const windows: ActiveUsageWindowSummary[] = ACTIVE_USAGE_WINDOW_DAYS.map((windowDays) => {
    const byVertical = emptyVerticalSummary();
    for (const { org, vertical } of evaluable) {
      const ev = evaluateActiveUsage({
        orgRef: org.orgRef,
        vertical,
        windowDays,
        now,
        events: org.events ?? [],
      });
      const summary = byVertical[vertical];
      summary.orgs++;
      if (ev.active) {
        summary.activeOrgs++;
        summary.qualifyingEvents += ev.count;
      }
    }
    const activeOrgs = ACTIVE_USAGE_VERTICALS.reduce((sum, v) => sum + byVertical[v].activeOrgs, 0);
    return { windowDays, activeOrgs, byVertical };
  });

  return { version: ACTIVE_USAGE_DEFINITION_VERSION, generatedAt: now.toISOString(), windows, excludedOrgs };
}

/* ───────────────────────────── aggregate (partner-reported) evidence ───────────────────────────── */

export type ActiveUsageAggregateExclusion =
  | 'UNKNOWN_VERTICAL'
  | 'SYNTHETIC_ORG'
  | 'UNSUPPORTED_WINDOW'
  | 'WINDOW_UNPROVEN'
  | 'WINDOW_MISMATCH'
  | 'NOT_COMPLETION_EVENT'
  | 'INVALID_COUNT';

export interface EvaluateCompletionAggregateInput {
  vertical: string | null | undefined;
  /** Completion event kind reported by the product SoR (canonical event or a documented alias). */
  completionKind: string | null | undefined;
  /** Completion count reported for `reportedWindowDays`. */
  countInWindow: number | null | undefined;
  /** The window the count was reported for; null when unknown (fails closed: WINDOW_UNPROVEN). */
  reportedWindowDays: number | null | undefined;
  /** The window the caller is evaluating. */
  windowDays: number;
  syntheticOrg?: boolean;
}

export interface ActiveUsageAggregateEvaluation {
  version: typeof ACTIVE_USAGE_DEFINITION_VERSION;
  vertical: ActiveUsageVertical | null;
  completionEvent: ActiveUsageCompletionEvent | null;
  completionKind: string | null;
  windowDays: number;
  reportedWindowDays: number | null;
  /** Canonical active-usage completions for the requested window; 0 when excluded. */
  count: number;
  active: boolean;
  /** null when the aggregate is admissible; otherwise why it is not D-65 active usage. */
  exclusion: ActiveUsageAggregateExclusion | null;
}

/**
 * Apply D-65 to a product-reported completion aggregate (e.g. the signed OPS-02 partner adoption
 * signals). Only the vertical's completion event, reported for the requested 7/30/90-day window,
 * for a non-synthetic organisation is admissible. Counts never cross windows: a 90-day count is
 * not a 30-day count.
 */
export function evaluateCompletionAggregate(input: EvaluateCompletionAggregateInput): ActiveUsageAggregateEvaluation {
  const definition = activeUsageDefinitionFor(input.vertical);
  const kind = norm(input.completionKind) || null;
  const reportedWindowDays =
    typeof input.reportedWindowDays === 'number' && Number.isFinite(input.reportedWindowDays)
      ? input.reportedWindowDays
      : null;

  const rejected = (exclusion: ActiveUsageAggregateExclusion): ActiveUsageAggregateEvaluation => ({
    version: ACTIVE_USAGE_DEFINITION_VERSION,
    vertical: definition?.vertical ?? null,
    completionEvent: definition?.completionEvent ?? null,
    completionKind: kind,
    windowDays: input.windowDays,
    reportedWindowDays,
    count: 0,
    active: false,
    exclusion,
  });

  if (!definition) return rejected('UNKNOWN_VERTICAL');
  if (input.syntheticOrg === true) return rejected('SYNTHETIC_ORG');
  const allowed = [definition.completionEvent, ...definition.completionEventAliases].map(norm);
  if (!kind || !allowed.includes(kind)) return rejected('NOT_COMPLETION_EVENT');
  if (!isActiveUsageWindowDays(input.windowDays)) return rejected('UNSUPPORTED_WINDOW');
  if (reportedWindowDays === null || !Number.isInteger(reportedWindowDays)) return rejected('WINDOW_UNPROVEN');
  if (!isActiveUsageWindowDays(reportedWindowDays) || reportedWindowDays !== input.windowDays) {
    return rejected('WINDOW_MISMATCH');
  }
  const raw = input.countInWindow;
  if (typeof raw !== 'number' || !Number.isFinite(raw) || !Number.isInteger(raw) || raw < 0) {
    return rejected('INVALID_COUNT');
  }
  return {
    version: ACTIVE_USAGE_DEFINITION_VERSION,
    vertical: definition.vertical,
    completionEvent: definition.completionEvent,
    completionKind: kind,
    windowDays: input.windowDays,
    reportedWindowDays,
    count: raw,
    active: raw > 0,
    exclusion: null,
  };
}

/* ───────────────────────────── synthetic organisation marker ───────────────────────────── */

export interface SyntheticUsageOrgFacts {
  orgRef?: string | null;
  createdBy?: string | null;
  legalName?: string | null;
  registrationAuthority?: string | null;
}

/**
 * Synthetic-organisation marker for usage exclusion. Mirrors the registry picker heuristic
 * (`control-plane/admin-options.controller.ts` isSyntheticOrg) and the fixture org-ref convention
 * (`synth-`, `synthetic:`, `synthetic-`, `fixture-`), so seeded/demo/test organisations never
 * inflate active usage.
 */
export function isSyntheticUsageOrg(f: SyntheticUsageOrgFacts): boolean {
  const ref = (f.orgRef ?? '').trim().toLowerCase();
  if (
    ref.startsWith('synth-') ||
    ref.startsWith('synthetic:') ||
    ref.startsWith('synthetic-') ||
    ref.startsWith('fixture-')
  ) {
    return true;
  }
  const createdBy = f.createdBy ?? '';
  const legalName = f.legalName ?? '';
  const authority = f.registrationAuthority ?? '';
  return (
    /^(synthetic|seed|test|demo)/i.test(createdBy) ||
    /^(synthetic|test|demo)\b|\[(test|synthetic)\]/i.test(legalName) ||
    /^(TEST|SYNTH)/i.test(authority)
  );
}

/** Human-readable D-65 rule text for API/UI (single source of truth with the definitions above). */
export function activeUsageRuleText(): string {
  const windows = ACTIVE_USAGE_WINDOW_DAYS.join('/');
  const perVertical = ACTIVE_USAGE_DEFINITIONS.map((d) => `${d.vertical}=${d.unit}`).join('; ');
  return (
    `D-65 active usage ${ACTIVE_USAGE_DEFINITION_VERSION}: a completed business transaction per vertical ` +
    `(${perVertical}); trailing ${windows}-day windows inclusive of both ends; excludes synthetic data ` +
    `(row or organisation), cancelled/voided/reversed/refunded transactions, automated/system events and ` +
    `mere authentication; confirmed bookings, holds and proxy counters never count.`
  );
}
