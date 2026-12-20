/**
 * D-73 — support workload, reopen, resolution quality, customer satisfaction and staffing-capacity
 * evidence model (founder directive APPROVED_IMPLEMENTATION 19 Dec 2026).
 *
 * ONE deterministic measurement definition for the existing Control Center support tickets
 * (`ControlCenterSupportTicket`). Pure: no Nest, no Prisma, no clock reads (`now` is passed in), no
 * randomness. Any change to an active/resolved status, the minimum samples, the satisfaction scale
 * or the rounding MUST publish a new SUPPORT_WORKLOAD_DEFINITION_VERSION.
 *
 * Rules:
 *  - Actual workload is the count of tickets that are ACTUALLY open (`OPEN` or `IN_PROGRESS`),
 *    split by queue, priority and assignee. It is never extrapolated from staffing, forecasts or
 *    any external capacity model.
 *  - A reopen is a status change from a resolved status (`RESOLVED` or `CLOSED`) back to an active
 *    status (`OPEN` or `IN_PROGRESS`). The ticket stores the cumulative `reopenCount`; this module
 *    derives the reopen rate from that counter and the tickets that were ever resolved.
 *  - Resolution quality is the first-pass resolution rate: tickets that are resolved/closed now
 *    without any recorded reopen, over all tickets ever resolved. It is a ticket-state measure,
 *    not a customer-verified quality score (`verifiedByCustomer: false`).
 *  - Customer satisfaction is reported ONLY from explicit satisfaction responses supplied by the
 *    caller. With no responses it is `UNAVAILABLE` (never 0, never a guess); below the minimum
 *    sample it is withheld (`INSUFFICIENT_SAMPLE`, value null).
 *  - Staffing capacity, seasonality and deflection are NEVER derived from ticket counts. Without
 *    authoritative evidence they are `UNPROVEN` with `claim: null` / `rate: null` / `signal: null`
 *    and the exact evidence still required. Ticket volume alone is not capacity evidence.
 */

export const SUPPORT_WORKLOAD_DEFINITION_VERSION = '2026-12-19.v1' as const;

export const SUPPORT_ACTIVE_STATUSES = ['OPEN', 'IN_PROGRESS'] as const;
export const SUPPORT_RESOLVED_STATUSES = ['RESOLVED', 'CLOSED'] as const;

/** Minimum number of ever-resolved tickets before a reopen rate / resolution quality rate is published. */
export const SUPPORT_WORKLOAD_MIN_RESOLVED_SAMPLE = 10;
/** Minimum number of valid customer-satisfaction responses before a mean is published. */
export const SUPPORT_SATISFACTION_MIN_RESPONSES = 10;
/** Satisfaction responses are on the documented 1–5 scale; anything else is excluded. */
export const SUPPORT_SATISFACTION_SCALE = { min: 1, max: 5 } as const;

/** Bounded row read used by services that feed this definition (truncation is reported, never hidden). */
export const SUPPORT_WORKLOAD_ROW_LIMIT = 1000;

export const SUPPORT_WORKLOAD_POLICY = {
  version: SUPPORT_WORKLOAD_DEFINITION_VERSION,
  activeStatuses: SUPPORT_ACTIVE_STATUSES,
  resolvedStatuses: SUPPORT_RESOLVED_STATUSES,
  minResolvedSample: SUPPORT_WORKLOAD_MIN_RESOLVED_SAMPLE,
  minSatisfactionResponses: SUPPORT_SATISFACTION_MIN_RESPONSES,
  satisfactionScale: SUPPORT_SATISFACTION_SCALE,
  rateDecimals: 4,
  satisfactionDecimals: 2,
} as const;

/** The evidence that would be required before any staffing-capacity claim could be made. */
export const SUPPORT_STAFFING_CAPACITY_REQUIRED_EVIDENCE = [
  'authoritative agent roster with scheduled support hours for the measured period',
  'measured handling time per ticket from time-stamped work logs',
  'service-level target and shift coverage window',
  'observed ticket arrivals for the same scope and period',
] as const;

/** The evidence that would be required before any seasonality claim could be made. */
export const SUPPORT_SEASONALITY_REQUIRED_EVIDENCE = [
  'at least two complete, comparable periods of ticket arrivals with a stable scope definition',
  'calendar, holiday and campaign events for those periods',
  'a published seasonal model with its validation error',
] as const;

/** The evidence that would be required before any deflection claim could be made. */
export const SUPPORT_DEFLECTION_REQUIRED_EVIDENCE = [
  'self-service / help-centre session and outcome data for the same customers and period',
  'contact intent data linked to ticket outcomes (resolved without contact)',
  'a published attribution rule separating deflection from non-contact',
] as const;

export type SupportWorkloadMetricStatus =
  | 'MEASURED'
  | 'PARTIAL_SAMPLE'
  | 'INSUFFICIENT_SAMPLE'
  | 'UNAVAILABLE'
  | 'UNPROVEN';

/** The minimum ticket shape the measurement reads (extra fields on real Prisma rows are ignored). */
export interface SupportWorkloadTicket {
  id?: string;
  status: string;
  priority?: string | null;
  queue?: string | null;
  assigneeSub?: string | null;
  reopenCount?: number | null;
}

export interface SupportWorkloadQueueCounts {
  total: number;
  open: number;
  inProgress: number;
  unassigned: number;
  highPriority: number;
}

export interface SupportWorkloadAssigneeCounts {
  total: number;
  highPriority: number;
}

export interface SupportActualWorkload {
  status: 'MEASURED' | 'PARTIAL_SAMPLE';
  basis: 'TICKETS_CURRENTLY_OPEN_OR_IN_PROGRESS';
  total: number;
  open: number;
  inProgress: number;
  assigned: number;
  unassigned: number;
  highPriority: number;
  byQueue: Record<string, SupportWorkloadQueueCounts>;
  byAssignee: Record<string, SupportWorkloadAssigneeCounts>;
}

export interface SupportReopenMeasure {
  status: 'MEASURED' | 'PARTIAL_SAMPLE' | 'INSUFFICIENT_SAMPLE';
  /** Tickets whose stored reopenCount is greater than zero (ever reopened). */
  reopenedTickets: number;
  /** Sum of stored reopenCount values (one ticket may be reopened more than once). */
  reopenEvents: number;
  /** Tickets that are resolved/closed now or were resolved at least once (reopenCount > 0). */
  everResolvedTickets: number;
  /** reopenedTickets / everResolvedTickets, rounded to 4 dp; null unless the sample is large enough. */
  reopenRate: number | null;
  sample: number;
  minSample: number;
  /** Stored reopenCount is forward-only: reopens before D-73 tracking were never recorded. */
  evidence: 'STORED_REOPEN_COUNT_FORWARD_ONLY';
}

export interface SupportResolutionQualityMeasure {
  status: 'MEASURED' | 'PARTIAL_SAMPLE' | 'INSUFFICIENT_SAMPLE';
  /** Tickets resolved/closed now with reopenCount === 0. */
  cleanResolvedTickets: number;
  everResolvedTickets: number;
  /** cleanResolvedTickets / everResolvedTickets, rounded to 4 dp; null unless the sample is large enough. */
  firstPassResolutionRate: number | null;
  sample: number;
  minSample: number;
  /** No customer confirmation or satisfaction response is linked to a ticket by this measure. */
  verifiedByCustomer: false;
  basis: 'TICKET_STATUS_AND_REOPEN_HISTORY';
}

export interface SupportSatisfactionMeasure {
  status: 'MEASURED' | 'INSUFFICIENT_SAMPLE' | 'UNAVAILABLE';
  /** Mean of valid responses on the 1–5 scale, rounded to 2 dp; null unless measured. */
  value: number | null;
  /** Responses supplied by the caller (including excluded invalid ones). */
  responses: number;
  validResponses: number;
  excludedInvalid: number;
  minResponses: number;
  scale: '1-5';
  reason: 'NO_SATISFACTION_RECORDED' | 'BELOW_MIN_SAMPLE' | null;
}

export interface SupportStaffingCapacityEvidence {
  status: 'UNPROVEN';
  evidenceRequired: true;
  /** Always null: this definition never produces a staffing-capacity number. */
  claim: null;
  reason: string;
  requiredEvidence: readonly string[];
}

export interface SupportSeasonalityEvidence {
  status: 'UNPROVEN';
  evidenceRequired: true;
  signal: null;
  reason: string;
  requiredEvidence: readonly string[];
}

export interface SupportDeflectionEvidence {
  status: 'UNPROVEN';
  evidenceRequired: true;
  rate: null;
  reason: string;
  requiredEvidence: readonly string[];
}

export interface SupportWorkloadReport {
  definitionVersion: typeof SUPPORT_WORKLOAD_DEFINITION_VERSION;
  generatedAt: string;
  basis: 'MEASURED_TICKET_ROWS';
  sample: {
    ticketsRead: number;
    truncated: boolean;
    complete: boolean;
    otherStatusTickets: number;
  };
  actualWorkload: SupportActualWorkload;
  reopen: SupportReopenMeasure;
  resolutionQuality: SupportResolutionQualityMeasure;
  customerSatisfaction: SupportSatisfactionMeasure;
  staffingCapacity: SupportStaffingCapacityEvidence;
  seasonality: SupportSeasonalityEvidence;
  deflection: SupportDeflectionEvidence;
}

export interface MeasureSupportWorkloadOptions {
  /** Clock; required so the module never reads the system clock itself. Invalid dates are refused. */
  now: Date | string;
  /** True when the caller's row read hit its cap; rates are then marked PARTIAL_SAMPLE. */
  truncated?: boolean;
  /** Explicit satisfaction responses on the 1–5 scale. Absent/empty ⇒ UNAVAILABLE, never zero. */
  satisfactionResponses?: readonly unknown[];
  minResolvedSample?: number;
  minSatisfactionResponses?: number;
}

/* ───────────────────────────── status / reopen helpers ───────────────────────────── */

export function normalizeSupportTicketStatus(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

export function isSupportTicketActiveStatus(status: unknown): boolean {
  return (SUPPORT_ACTIVE_STATUSES as readonly string[]).includes(normalizeSupportTicketStatus(status));
}

export function isSupportTicketResolvedStatus(status: unknown): boolean {
  return (SUPPORT_RESOLVED_STATUSES as readonly string[]).includes(normalizeSupportTicketStatus(status));
}

/**
 * Reopen detection for one ticket status change: resolved (`RESOLVED`/`CLOSED`) → active
 * (`OPEN`/`IN_PROGRESS`). Any other move (including unknown states) is not a reopen.
 */
export function isSupportTicketReopen(previousStatus: unknown, nextStatus: unknown): boolean {
  return isSupportTicketResolvedStatus(previousStatus) && isSupportTicketActiveStatus(nextStatus);
}

function safeReopenCount(raw: unknown): number {
  const n = typeof raw === 'number' ? raw : Number(raw);
  if (!Number.isFinite(n) || n <= 0) return 0;
  return Math.trunc(n);
}

function roundTo(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

function positiveInteger(value: unknown, fallback: number, name: string): number {
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1) {
    throw new RangeError(`support workload: ${name} must be a positive integer`);
  }
  return value;
}

/* ───────────────────────────── frozen evidence-required blocks ───────────────────────────── */

const STAFFING_CAPACITY_UNPROVEN: SupportStaffingCapacityEvidence = Object.freeze({
  status: 'UNPROVEN' as const,
  evidenceRequired: true as const,
  claim: null,
  reason: 'NO_STAFFING_CAPACITY_EVIDENCE: ticket counts alone do not establish agent availability, handling time or shift coverage',
  requiredEvidence: Object.freeze([...SUPPORT_STAFFING_CAPACITY_REQUIRED_EVIDENCE]),
});

const SEASONALITY_UNPROVEN: SupportSeasonalityEvidence = Object.freeze({
  status: 'UNPROVEN' as const,
  evidenceRequired: true as const,
  signal: null,
  reason: 'NO_SEASONALITY_MODEL: ticket rows carry no validated comparable-period history or seasonal model',
  requiredEvidence: Object.freeze([...SUPPORT_SEASONALITY_REQUIRED_EVIDENCE]),
});

const DEFLECTION_UNPROVEN: SupportDeflectionEvidence = Object.freeze({
  status: 'UNPROVEN' as const,
  evidenceRequired: true as const,
  rate: null,
  reason: 'NO_DEFLECTION_SOURCE: support tickets record contacts, not self-service sessions avoided',
  requiredEvidence: Object.freeze([...SUPPORT_DEFLECTION_REQUIRED_EVIDENCE]),
});

/** The non-negotiable evidence blocks; frozen so a caller can never turn them into a capacity claim. */
export function supportCapacityEvidenceBlocks() {
  return {
    staffingCapacity: STAFFING_CAPACITY_UNPROVEN,
    seasonality: SEASONALITY_UNPROVEN,
    deflection: DEFLECTION_UNPROVEN,
  } as const;
}

/* ───────────────────────────── the measurement ───────────────────────────── */

/**
 * Deterministic D-73 measurement over support ticket rows plus explicit satisfaction responses.
 * Never produces a staffing-capacity, seasonality or deflection claim.
 */
export function measureSupportWorkload(
  tickets: readonly SupportWorkloadTicket[],
  options: MeasureSupportWorkloadOptions,
): SupportWorkloadReport {
  const now = options.now instanceof Date ? options.now : new Date(options.now);
  if (Number.isNaN(now.getTime())) throw new RangeError('support workload: invalid clock');
  const minResolvedSample = positiveInteger(options.minResolvedSample, SUPPORT_WORKLOAD_MIN_RESOLVED_SAMPLE, 'minResolvedSample');
  const minSatisfactionResponses = positiveInteger(
    options.minSatisfactionResponses,
    SUPPORT_SATISFACTION_MIN_RESPONSES,
    'minSatisfactionResponses',
  );
  const truncated = options.truncated === true;

  let open = 0;
  let inProgress = 0;
  let assigned = 0;
  let unassigned = 0;
  let highPriority = 0;
  let otherStatusTickets = 0;
  let reopenedTickets = 0;
  let reopenEvents = 0;
  let cleanResolvedTickets = 0;
  const byQueue: Record<string, SupportWorkloadQueueCounts> = {};
  const byAssignee: Record<string, SupportWorkloadAssigneeCounts> = {};

  for (const ticket of tickets) {
    const status = normalizeSupportTicketStatus(ticket.status);
    const reopenCount = safeReopenCount(ticket.reopenCount);
    if (reopenCount > 0) {
      reopenedTickets += 1;
      reopenEvents += reopenCount;
    }
    const active = (SUPPORT_ACTIVE_STATUSES as readonly string[]).includes(status);
    const resolved = (SUPPORT_RESOLVED_STATUSES as readonly string[]).includes(status);
    if (!active && !resolved && !(reopenCount > 0)) {
      otherStatusTickets += 1;
      continue;
    }
    if (resolved && reopenCount === 0) cleanResolvedTickets += 1;
    if (!active) continue;

    const isOpen = status === 'OPEN';
    const isInProgress = status === 'IN_PROGRESS';
    if (isOpen) open += 1;
    if (isInProgress) inProgress += 1;
    const isHigh = String(ticket.priority ?? '').trim().toUpperCase() === 'HIGH';
    if (isHigh) highPriority += 1;
    const assignee = typeof ticket.assigneeSub === 'string' ? ticket.assigneeSub.trim() : '';
    if (assignee) assigned += 1;
    else unassigned += 1;
    const queue = (typeof ticket.queue === 'string' && ticket.queue.trim() ? ticket.queue.trim().toUpperCase() : 'GENERAL');
    const q = (byQueue[queue] ??= { total: 0, open: 0, inProgress: 0, unassigned: 0, highPriority: 0 });
    q.total += 1;
    if (isOpen) q.open += 1;
    if (isInProgress) q.inProgress += 1;
    if (!assignee) q.unassigned += 1;
    if (isHigh) q.highPriority += 1;
    if (assignee) {
      const a = (byAssignee[assignee] ??= { total: 0, highPriority: 0 });
      a.total += 1;
      if (isHigh) a.highPriority += 1;
    }
  }

  const workloadTotal = open + inProgress;
  const sampleComplete = !truncated;
  const everResolvedTickets = cleanResolvedTickets + reopenedTickets;
  const enoughResolved = everResolvedTickets >= minResolvedSample;
  const rateStatus: SupportReopenMeasure['status'] = !enoughResolved
    ? 'INSUFFICIENT_SAMPLE'
    : sampleComplete
      ? 'MEASURED'
      : 'PARTIAL_SAMPLE';

  const reopen: SupportReopenMeasure = {
    status: rateStatus,
    reopenedTickets,
    reopenEvents,
    everResolvedTickets,
    reopenRate: enoughResolved ? roundTo(reopenedTickets / everResolvedTickets, SUPPORT_WORKLOAD_POLICY.rateDecimals) : null,
    sample: everResolvedTickets,
    minSample: minResolvedSample,
    evidence: 'STORED_REOPEN_COUNT_FORWARD_ONLY',
  };

  const resolutionQuality: SupportResolutionQualityMeasure = {
    status: rateStatus,
    cleanResolvedTickets,
    everResolvedTickets,
    firstPassResolutionRate: enoughResolved
      ? roundTo(cleanResolvedTickets / everResolvedTickets, SUPPORT_WORKLOAD_POLICY.rateDecimals)
      : null,
    sample: everResolvedTickets,
    minSample: minResolvedSample,
    verifiedByCustomer: false,
    basis: 'TICKET_STATUS_AND_REOPEN_HISTORY',
  };

  const actualWorkload: SupportActualWorkload = {
    status: sampleComplete ? 'MEASURED' : 'PARTIAL_SAMPLE',
    basis: 'TICKETS_CURRENTLY_OPEN_OR_IN_PROGRESS',
    total: workloadTotal,
    open,
    inProgress,
    assigned,
    unassigned,
    highPriority,
    byQueue,
    byAssignee,
  };

  /* customer satisfaction: explicit responses only, minimum sample, 1–5 scale */
  const rawResponses = options.satisfactionResponses ?? [];
  let validSum = 0;
  let validResponses = 0;
  for (const raw of rawResponses) {
    const n = typeof raw === 'number' ? raw : typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : Number.NaN;
    if (!Number.isFinite(n) || n < SUPPORT_SATISFACTION_SCALE.min || n > SUPPORT_SATISFACTION_SCALE.max) continue;
    validSum += n;
    validResponses += 1;
  }
  const excludedInvalid = rawResponses.length - validResponses;
  const customerSatisfaction: SupportSatisfactionMeasure =
    validResponses === 0
      ? {
          status: 'UNAVAILABLE',
          value: null,
          responses: rawResponses.length,
          validResponses,
          excludedInvalid,
          minResponses: minSatisfactionResponses,
          scale: '1-5',
          reason: 'NO_SATISFACTION_RECORDED',
        }
      : validResponses < minSatisfactionResponses
        ? {
            status: 'INSUFFICIENT_SAMPLE',
            value: null,
            responses: rawResponses.length,
            validResponses,
            excludedInvalid,
            minResponses: minSatisfactionResponses,
            scale: '1-5',
            reason: 'BELOW_MIN_SAMPLE',
          }
        : {
            status: 'MEASURED',
            value: roundTo(validSum / validResponses, SUPPORT_WORKLOAD_POLICY.satisfactionDecimals),
            responses: rawResponses.length,
            validResponses,
            excludedInvalid,
            minResponses: minSatisfactionResponses,
            scale: '1-5',
            reason: null,
          };

  const evidence = supportCapacityEvidenceBlocks();

  return {
    definitionVersion: SUPPORT_WORKLOAD_DEFINITION_VERSION,
    generatedAt: now.toISOString(),
    basis: 'MEASURED_TICKET_ROWS',
    sample: {
      ticketsRead: tickets.length,
      truncated,
      complete: sampleComplete,
      otherStatusTickets,
    },
    actualWorkload,
    reopen,
    resolutionQuality,
    customerSatisfaction,
    staffingCapacity: evidence.staffingCapacity,
    seasonality: evidence.seasonality,
    deflection: evidence.deflection,
  };
}
