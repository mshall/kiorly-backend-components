/**
 * Support queue depth (WS5): derive SLA state from ticket priority + age.
 *
 * Tickets still have no stored deadline column — thresholds are fixed ops
 * policy (not money, not clinical). HIGH/NORMAL/LOW map to due-at offsets
 * from createdAt so the queue board can show BREACHED / AT_RISK without a
 * new scheduler service.
 */

export const SUPPORT_PRIORITIES = ['LOW', 'NORMAL', 'HIGH'] as const;
export type SupportPriority = (typeof SUPPORT_PRIORITIES)[number];

/** Documented ages (ms) from createdAt until the ticket is considered due. */
export const SUPPORT_SLA_DUE_MS: Readonly<Record<SupportPriority, number>> = {
  HIGH: 4 * 60 * 60_000, // 4h
  NORMAL: 24 * 60 * 60_000, // 24h
  LOW: 72 * 60 * 60_000, // 72h
};

/** At-risk window before due (same board threshold as other queues: 1h). */
export const SUPPORT_SLA_AT_RISK_MS = 60 * 60_000;

export function normalizeSupportPriority(raw: unknown): SupportPriority {
  const p = String(raw ?? 'NORMAL').toUpperCase();
  if (p === 'HIGH' || p === 'LOW' || p === 'NORMAL') return p;
  return 'NORMAL';
}

/** Synthetic dueAt = createdAt + priority window (no DB column required). */
export function supportDueAt(createdAt: Date, priority: unknown): Date {
  const ms = SUPPORT_SLA_DUE_MS[normalizeSupportPriority(priority)];
  return new Date(createdAt.getTime() + ms);
}

export type SupportAgeBucket = 'fresh' | 'aging' | 'stale' | 'critical';

/**
 * Age buckets for support list depth (display only).
 * fresh < 4h, aging < 24h, stale < 72h, critical ≥ 72h (or HIGH overdue).
 */
export function supportAgeBucket(createdAt: Date, priority: unknown, now = new Date()): SupportAgeBucket {
  const age = now.getTime() - createdAt.getTime();
  const p = normalizeSupportPriority(priority);
  if (p === 'HIGH' && age >= SUPPORT_SLA_DUE_MS.HIGH) return 'critical';
  if (age >= SUPPORT_SLA_DUE_MS.LOW) return 'critical';
  if (age >= SUPPORT_SLA_DUE_MS.NORMAL) return 'stale';
  if (age >= SUPPORT_SLA_DUE_MS.HIGH) return 'aging';
  return 'fresh';
}

export function supportSlaSummary(
  rows: readonly { createdAt: Date; priority: string }[],
  now = new Date(),
): { state: 'BREACHED' | 'AT_RISK' | 'ON_TRACK' | 'NO_SLA'; breached: number; atRisk: number; nextDueAt: string | null } {
  if (!rows.length) return { state: 'NO_SLA', breached: 0, atRisk: 0, nextDueAt: null };
  let breached = 0;
  let atRisk = 0;
  let next: number | null = null;
  for (const r of rows) {
    const due = supportDueAt(r.createdAt, r.priority).getTime();
    const ms = due - now.getTime();
    if (ms < 0) breached += 1;
    else if (ms <= SUPPORT_SLA_AT_RISK_MS) atRisk += 1;
    if (next == null || due < next) next = due;
  }
  const state = breached > 0 ? 'BREACHED' : atRisk > 0 ? 'AT_RISK' : 'ON_TRACK';
  return { state, breached, atRisk, nextDueAt: next != null ? new Date(next).toISOString() : null };
}
