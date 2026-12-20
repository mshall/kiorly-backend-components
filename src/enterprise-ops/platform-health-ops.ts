/**
 * CLOSE-034 ENT-06 platform health snapshot helpers (pure).
 */
export type OutboxCounts = { pending: number; failed: number; dead: number };

export function platformHealthSummary(input: {
  outbox: OutboxCounts;
  openIncidents: number;
  breachedSupport: number;
  openCompliance: number;
}) {
  const stress =
    input.outbox.failed + input.outbox.dead > 10 || input.openIncidents > 0 || input.breachedSupport > 5
      ? 'ELEVATED'
      : input.outbox.pending > 50
        ? 'WATCH'
        : 'NORMAL';
  return { stress, ...input, at: new Date().toISOString() };
}

export const INCIDENT_STATUSES = ['DECLARED', 'INVESTIGATING', 'IDENTIFIED', 'MITIGATED', 'RESOLVED', 'POSTMORTEM', 'CLOSED'] as const;