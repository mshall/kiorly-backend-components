/**
 * D-72 — central, versioned support root-cause taxonomy and the recurring-issue policy.
 *
 * ONE taxonomy for classifying support tickets and ONE deterministic rule for deciding when a
 * support issue recurs and may be linked to a product defect. Pure: no Nest, no Prisma, no clock
 * reads (callers pass `now`). Any change to a code, its category, its defect-linkability or the
 * recurrence threshold/window MUST publish a new SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION.
 *
 * Rules:
 *  - Only a code in SUPPORT_ROOT_CAUSES is accepted; unknown / empty input is refused (fail closed).
 *  - Only a PRODUCT_DEFECT-category code is defect-linkable. Every other category is recorded for
 *    reporting but can never be linked to a product defect.
 *  - An issue is recurring when at least SUPPORT_RECURRENCE_THRESHOLD support tickets share the same
 *    root-cause code + taxonomy version + productScope + market and were created inside the trailing
 *    SUPPORT_RECURRENCE_WINDOW_DAYS-day window `[now - windowDays, now]`.
 *  - `queues` maps each root cause to the existing OPS-06 support queues (support-ops.ts
 *    SUPPORT_QUEUES) it most often originates from; it is guidance, never an authorization gate.
 */

export const SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION = '2026-12-19.v1' as const;

export const SUPPORT_ROOT_CAUSE_CATEGORIES = [
  'PRODUCT_DEFECT',
  'DATA_QUALITY',
  'USER_ERROR',
  'EXPECTATION_GAP',
  'CONFIGURATION',
  'INTEGRATION_DEPENDENCY',
  'CAPACITY_PERFORMANCE',
  'POLICY_OR_ACCESS',
  'OTHER',
] as const;
export type SupportRootCauseCategory = (typeof SUPPORT_ROOT_CAUSE_CATEGORIES)[number];

export interface SupportRootCauseDefinition {
  /** Stable canonical code stored on the ticket (UPPER_SNAKE_CASE). */
  code: string;
  category: SupportRootCauseCategory;
  /** Operator-facing English label; localized copy belongs to the UI, never stored here. */
  label: string;
  /** Existing OPS-06 support queues this root cause most often originates from. */
  queues: readonly string[];
}

export const SUPPORT_ROOT_CAUSES: readonly SupportRootCauseDefinition[] = [
  // ── PRODUCT_DEFECT: wrong product behaviour — the only category that can link to a product defect ──
  { code: 'DEFECT_BOOKING_FLOW', category: 'PRODUCT_DEFECT', label: 'Booking or appointment state is incorrect', queues: ['BOOKING'] },
  { code: 'DEFECT_PAYMENT_FLOW', category: 'PRODUCT_DEFECT', label: 'Payment, refund or payout is incorrect', queues: ['PAYMENT'] },
  { code: 'DEFECT_PHARMACY_ORDER', category: 'PRODUCT_DEFECT', label: 'Pharmacy order fulfilment is incorrect', queues: ['PHARMACY'] },
  { code: 'DEFECT_LAB_ORDER', category: 'PRODUCT_DEFECT', label: 'Lab order or result delivery is incorrect', queues: ['LAB'] },
  { code: 'DEFECT_IMAGING_ORDER', category: 'PRODUCT_DEFECT', label: 'Imaging order or report delivery is incorrect', queues: ['IMAGING'] },
  { code: 'DEFECT_PROVIDER_ONBOARDING', category: 'PRODUCT_DEFECT', label: 'Provider onboarding flow is incorrect', queues: ['PROVIDER_ONBOARDING'] },
  { code: 'DEFECT_ACCOUNT_ACCESS', category: 'PRODUCT_DEFECT', label: 'Account or identity access behaviour is incorrect', queues: ['ACCOUNT', 'IDENTITY'] },
  { code: 'DEFECT_NOTIFICATIONS', category: 'PRODUCT_DEFECT', label: 'Notification delivery is incorrect or missing', queues: ['TECHNICAL', 'GENERAL'] },
  { code: 'DEFECT_INTEGRATION_SYNC', category: 'PRODUCT_DEFECT', label: 'Integration or data synchronisation is incorrect', queues: ['TECHNICAL'] },
  { code: 'DEFECT_INTERFACE', category: 'PRODUCT_DEFECT', label: 'Interface rendering or navigation is broken', queues: ['TECHNICAL', 'GENERAL'] },
  // ── Non-defect causes: recorded, never defect-linkable ──
  { code: 'DATA_MISMATCH', category: 'DATA_QUALITY', label: 'Records disagree across sources or screens', queues: ['GENERAL', 'BOOKING', 'PAYMENT'] },
  { code: 'DATA_INCOMPLETE', category: 'DATA_QUALITY', label: 'Required record data is missing or late', queues: ['GENERAL'] },
  { code: 'USER_ENTRY_ERROR', category: 'USER_ERROR', label: 'User entered or selected the wrong data', queues: ['GENERAL', 'BOOKING', 'PAYMENT'] },
  { code: 'USER_MISUNDERSTANDING', category: 'EXPECTATION_GAP', label: 'Product worked as designed; the outcome was unexpected', queues: ['GENERAL'] },
  { code: 'GUIDANCE_MISSING', category: 'EXPECTATION_GAP', label: 'Guidance or copy is missing or unclear', queues: ['GENERAL', 'PROVIDER_ONBOARDING'] },
  { code: 'ORG_CONFIGURATION', category: 'CONFIGURATION', label: 'Organisation, tenant or listing configuration caused the issue', queues: ['ACCOUNT', 'PROVIDER_ONBOARDING'] },
  { code: 'THIRD_PARTY_OUTAGE', category: 'INTEGRATION_DEPENDENCY', label: 'Third-party or partner system was unavailable or limited', queues: ['PAYMENT', 'TECHNICAL'] },
  { code: 'CAPACITY_DEGRADATION', category: 'CAPACITY_PERFORMANCE', label: 'Latency or throughput degraded the workflow', queues: ['TECHNICAL'] },
  { code: 'POLICY_RESTRICTION', category: 'POLICY_OR_ACCESS', label: 'Policy, entitlement or access rule restricted the workflow', queues: ['IDENTITY', 'ACCOUNT', 'PAYMENT'] },
  { code: 'UNCLASSIFIED_OTHER', category: 'OTHER', label: 'Other cause, not yet mapped to a category', queues: ['GENERAL'] },
] as const;

/** The complete taxonomy as one versioned object (API/reporting consumers read this, never a copy). */
export const SUPPORT_ROOT_CAUSE_TAXONOMY = {
  version: SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION,
  name: 'Kiorly support root-cause taxonomy',
  categories: SUPPORT_ROOT_CAUSE_CATEGORIES,
  causes: SUPPORT_ROOT_CAUSES,
  defectLinkableCategories: ['PRODUCT_DEFECT'],
  recurrence: { threshold: 3, windowDays: 30 },
} as const;

const CAUSE_BY_CODE: ReadonlyMap<string, SupportRootCauseDefinition> = new Map(SUPPORT_ROOT_CAUSES.map((c) => [c.code, c]));

export type SupportRootCauseValidation =
  | {
      ok: true;
      code: string;
      cause: SupportRootCauseDefinition;
      taxonomyVersion: typeof SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION;
    }
  | { ok: false; reason: 'MISSING' | 'UNKNOWN'; input: string | null };

/** Trim + upper-case a candidate code (canonical codes are UPPER_SNAKE_CASE). */
export function normalizeSupportRootCauseInput(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim().toUpperCase() : '';
}

/** Fail-closed validation: only a canonical code of the current taxonomy is accepted. */
export function validateSupportRootCauseCode(raw: unknown): SupportRootCauseValidation {
  const normalized = normalizeSupportRootCauseInput(raw);
  if (!normalized) return { ok: false, reason: 'MISSING', input: null };
  const cause = CAUSE_BY_CODE.get(normalized);
  if (!cause) return { ok: false, reason: 'UNKNOWN', input: normalized.slice(0, 80) };
  return { ok: true, code: cause.code, cause, taxonomyVersion: SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION };
}

export function supportRootCauseByCode(raw: unknown): SupportRootCauseDefinition | null {
  const normalized = normalizeSupportRootCauseInput(raw);
  return normalized ? CAUSE_BY_CODE.get(normalized) ?? null : null;
}

/** Only PRODUCT_DEFECT-category root causes may be linked to a product defect. */
export function isDefectLinkableSupportRootCause(cause: Pick<SupportRootCauseDefinition, 'category'> | SupportRootCauseCategory | null | undefined): boolean {
  const category = typeof cause === 'string' ? cause : cause?.category;
  return category === 'PRODUCT_DEFECT';
}

export const SUPPORT_RECURRENCE_THRESHOLD = 3;
export const SUPPORT_RECURRENCE_WINDOW_DAYS = 30;
export const SUPPORT_RECURRENCE_POLICY = {
  threshold: SUPPORT_RECURRENCE_THRESHOLD,
  windowDays: SUPPORT_RECURRENCE_WINDOW_DAYS,
} as const;

export type SupportRecurrenceAssessment = {
  count: number;
  threshold: number;
  windowDays: number;
  recurring: boolean;
  /** Inclusive start of the trailing window, ISO-8601. */
  windowStart: string;
};

/** Inclusive start of the trailing recurrence window `now - windowDays` (invalid clock is refused). */
export function supportRecurrenceWindowStart(now: Date | string, windowDays: number = SUPPORT_RECURRENCE_WINDOW_DAYS): Date {
  const base = now instanceof Date ? now : new Date(now);
  if (Number.isNaN(base.getTime())) throw new RangeError('support recurrence: invalid clock');
  return new Date(base.getTime() - windowDays * 24 * 60 * 60 * 1000);
}

/** Deterministic recurrence assessment from a count of qualifying tickets in the window. */
export function assessSupportRecurrence(
  count: number,
  now: Date | string,
  policy: { threshold: number; windowDays: number } = SUPPORT_RECURRENCE_POLICY,
): SupportRecurrenceAssessment {
  const safeCount = Number.isFinite(count) ? Math.max(0, Math.trunc(count)) : 0;
  return {
    count: safeCount,
    threshold: policy.threshold,
    windowDays: policy.windowDays,
    recurring: safeCount >= policy.threshold,
    windowStart: supportRecurrenceWindowStart(now, policy.windowDays).toISOString(),
  };
}
