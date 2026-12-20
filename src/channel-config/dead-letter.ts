/**
 * Retry and dead letter policy for outbound messages (pure) plus the failure-sink registry the engagement layer reports into. Delivery is at-least-once with a bounded number of
 * attempts: a retryable failure (provider down, rate limit, timeout) is scheduled again with exponential backoff and jitter-free determinism (tests pin it); a non-retryable one
 * (bad recipient, unapproved template, consent) or an exhausted budget becomes a DEAD row that ops can inspect, requeue or discard. Nothing here stores a recipient or a body.
 */
export interface RetryPolicy { maxAttempts: number; baseDelayMs: number; maxDelayMs: number }
export const DEFAULT_RETRY: RetryPolicy = { maxAttempts: 5, baseDelayMs: 60_000, maxDelayMs: 6 * 3_600_000 };

export type FailureDecision = { action: 'RETRY'; attempt: number; nextAttemptAt: Date } | { action: 'DEAD'; attempt: number; reason: 'NOT_RETRYABLE' | 'ATTEMPTS_EXHAUSTED' };
export function decideFailure(i: { priorAttempts: number; retryable: boolean; now: Date; policy?: Partial<RetryPolicy> }): FailureDecision {
  const p = { ...DEFAULT_RETRY, ...(i.policy ?? {}) }; const attempt = i.priorAttempts + 1;
  if (!i.retryable) return { action: 'DEAD', attempt, reason: 'NOT_RETRYABLE' };
  if (attempt >= p.maxAttempts) return { action: 'DEAD', attempt, reason: 'ATTEMPTS_EXHAUSTED' };
  return { action: 'RETRY', attempt, nextAttemptAt: new Date(i.now.getTime() + Math.min(p.maxDelayMs, p.baseDelayMs * 2 ** (attempt - 1))) };
}

/** Failures that must not be retried even if the adapter says "retryable" is unknown: the stored error code decides. */
export const isRetryableError = (code: string | undefined): boolean => /(^|:)(PROVIDER_(TIMEOUT|NETWORK|RATE_LIMITED|PROVIDER_UNAVAILABLE|SMTP_4)|THROTTLED|RATE_BUDGET)/.test(code ?? '');

export interface DeliveryFailure { messageId: string | null; channel: string; error: string; retryable: boolean; provider?: string }
type Sink = (f: DeliveryFailure) => Promise<void>;
let sink: Sink | null = null;
export const setFailureSink = (s: Sink | null) => { sink = s; };
/** Best effort: reporting a failure can never fail the delivery path. */
export async function reportDeliveryFailure(f: DeliveryFailure): Promise<void> { try { await sink?.(f); } catch { /* the dead-letter store must never break delivery */ } }

type OkSink = (messageId: string) => Promise<void>;
let okSink: OkSink | null = null;
export const setSuccessSink = (s: OkSink | null) => { okSink = s; };
/** A message delivered after earlier failures closes its ledger row. Best effort. */
export async function reportDeliverySuccess(messageId: string): Promise<void> { try { await okSink?.(messageId); } catch { /* never breaks delivery */ } }
