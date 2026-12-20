/**
 * R11-09 — Pure scheduler helpers for durable provider follow-up ticks.
 * No Nest, no Prisma. JOBS_ENABLED and the follow-up flag stay OFF-by-default gates
 * in the job / service (this module only computes bounds and retry).
 */
import { cfg } from '../common/config';
import { providerFollowupAutomationEnabled } from './provider-followup';

export const FOLLOWUP_SCHEDULER_LEASE_ID = 'provider-followup';
export const FOLLOWUP_SCHEDULER_ACTOR_SUB = 'system:provider-followup-scheduler';
export const FOLLOWUP_TICK_LEASE_MS = 5 * 60_000;
export const FOLLOWUP_RUN_LEASE_MS = 5 * 60_000;
export const FOLLOWUP_TARGET_BATCH = 25;
export const FOLLOWUP_RUN_BATCH = 20;
export const FOLLOWUP_MAX_ATTEMPTS = 5;
export const FOLLOWUP_RETRY_BASE_MS = 60_000;

export function followupSchedulerJobsAllowed(
  env: NodeJS.ProcessEnv = process.env,
  jobsEnabled = cfg().jobsEnabled,
): boolean {
  return jobsEnabled && providerFollowupAutomationEnabled(env);
}

export function followupRetryDelayMs(attemptCount: number): number {
  const n = Math.max(0, Math.min(attemptCount, 8));
  return FOLLOWUP_RETRY_BASE_MS * 2 ** n;
}

export function followupRetryableFailure(skipReason: string | null | undefined): boolean {
  if (!skipReason) return true;
  if (skipReason.startsWith('FACTS_STALE')) return false;
  if (skipReason === 'FORBIDDEN_ACTION_GUARD') return false;
  if (skipReason === 'RULE_INACTIVE') return false;
  return true;
}

export function nextCursor(ids: readonly string[], previous: string | null | undefined): string | null {
  if (!ids.length) return previous ?? null;
  return ids[ids.length - 1] ?? previous ?? null;
}

export function boundedTake(raw: unknown, fallback: number, max: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 1) return fallback;
  return Math.min(Math.floor(n), max);
}
