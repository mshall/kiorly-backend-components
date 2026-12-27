import { backoffJitteredMsCapped, backoffMsCapped, outboxRelayConfig } from './outbox-claim';
import type { OutboxAttemptCaps, OutboxCapSource } from './outbox-claim';

/**
 * P12-02-4b: per-type retry policy for the transactional outbox. OPT-IN: a type that nobody registers keeps today's behaviour exactly (the
 * configured attempt cap, default 8, and the 300 s backoff cap). `retryPolicyFor` is the ONLY place the library reads the configured cap
 * (a grep test enforces it); the claim SQL, the lease expiry, both delivery paths and the cross-database pass all ask it.
 */
export interface OutboxRetryPolicy {
  /** The row is DEAD once this many attempts have been made. */
  attemptCap: number;
  /** Upper bound of the delay after one attempt (the delay after attempt k is min(backoffCapMs, 1 s * 2^k)). */
  backoffCapMs: number;
}
export interface OutboxRetryPolicyInput extends OutboxRetryPolicy {
  /** Documentation and tests only: the age after which the event is worthless. Never read by the relay. */
  maxAgeMs?: number;
}

const DEFAULT_BACKOFF_CAP_MS = 300_000;
const policies = new Map<string, OutboxRetryPolicy>();

const isPositiveInt = (n: unknown): n is number => typeof n === 'number' && Number.isInteger(n) && n >= 1;

/** Register the policy of one outbox type (exact match). Idempotent for identical values; a different policy for the same type is refused. */
export function registerOutboxRetryPolicy(type: string, input: OutboxRetryPolicyInput): void {
  if (!type) throw new Error('registerOutboxRetryPolicy: type is required');
  if (!isPositiveInt(input.attemptCap)) throw new Error(`registerOutboxRetryPolicy(${type}): attemptCap must be a positive integer`);
  if (!isPositiveInt(input.backoffCapMs)) throw new Error(`registerOutboxRetryPolicy(${type}): backoffCapMs must be a positive integer`);
  const next: OutboxRetryPolicy = { attemptCap: input.attemptCap, backoffCapMs: input.backoffCapMs };
  const had = policies.get(type);
  if (had && (had.attemptCap !== next.attemptCap || had.backoffCapMs !== next.backoffCapMs)) {
    throw new Error(`registerOutboxRetryPolicy(${type}): a different policy is already registered for this type`);
  }
  policies.set(type, next);
}

/** Test helper: forget every registered policy. */
export function clearOutboxRetryPoliciesForTest(): void { policies.clear(); }

/** The policy of one outbox type. `base` is the relay configuration whose cap applies to every type without its own policy. */
export function retryPolicyFor(type: string, base: OutboxCapSource = outboxRelayConfig()): OutboxRetryPolicy {
  const own = policies.get(type);
  if (own) return { attemptCap: own.attemptCap, backoffCapMs: own.backoffCapMs };
  return { attemptCap: base.maxAttempts, backoffCapMs: DEFAULT_BACKOFF_CAP_MS };
}

/** What the claim SQL needs: the cap of every type without a policy, and one cap per registered type. */
export function outboxAttemptCaps(base: OutboxCapSource = outboxRelayConfig()): OutboxAttemptCaps {
  const byType: Record<string, number> = {};
  for (const type of [...policies.keys()].sort()) byType[type] = retryPolicyFor(type, base).attemptCap;
  return { fallback: retryPolicyFor('', base).attemptCap, byType };
}

/** Delay before the next attempt after attempt number `attempts` (>= 1). With the default policy this is exactly backoffMs / backoffJitteredMs. */
export function retryDelayMs(policy: OutboxRetryPolicy, attempts: number, jitter: boolean, rng: () => number = Math.random): number {
  return jitter ? backoffJitteredMsCapped(attempts, rng, policy.backoffCapMs) : backoffMsCapped(attempts, policy.backoffCapMs);
}

/**
 * Thrown by a handler to say the event can never succeed (for example `400 DIRECT_SEND_STALE`): the relay marks the row DEAD at once in both delivery
 * paths, burns no further attempt and logs a count-only line. `reason` is a short code, never a recipient, body or payload.
 */
export class NonRetryableOutboxError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'NonRetryableOutboxError';
  }
}

/**
 * P12-02-6: thrown by a handler that completes an obsolete event as a cancel (for example `ROUTER_CLAIMED` on a HELD inbound relay row).
 * The relay marks the row DEAD with `reason`, burns NO failed attempt (claim mode off keeps `attempts` unchanged; lease mode decrements the
 * attempt the claim incremented) and logs a count-only line. `reason` is a short code, never a recipient, body or payload.
 */
export class OutboxCancelledError extends Error {
  constructor(public readonly reason: string) {
    super(reason);
    this.name = 'OutboxCancelledError';
  }
}
