import type { EnqueueInput, OutboxHandler } from '../outbox/outbox-public';
import { NonRetryableOutboxError, registerOutboxRetryPolicy } from '../outbox/outbox-public';
import { PortError } from './port-contract';

/**
 * P12-02-4b: one outbox type per age tier of `notify.sendDirect` (`svc.port.notify.sendDirect:<tier>`), each with its own retry policy, so a push
 * that must arrive within the hour is not retried for 22 hours and a notice is not dead after four minutes. Opt-in: nothing selects a tier unless the
 * caller passes `tier`, and every other op keeps the type `svc.port.<port>.<op>` and the default policy (8 attempts, 300 s cap, about 4 minutes).
 *
 * Numbers (revision 5 of the P12-02 design, recomputed by W948; formula results, not measurements): the delay after attempt k is min(cap, 2^k) s, so the
 * last attempt falls sum(k = 1 .. attempts - 1) of those after the first: conv 254 s, hour 3 210 s, hours4 12 846 s, notice 70 446 s, each at most 90 % of
 * the tier's max age. The owner rejects an over-age event as 400 DIRECT_SEND_STALE; the formula is a lower bound and that age check is the guarantee.
 */
export type SendDirectTier = 'conv' | 'hour' | 'hours4' | 'notice';
export const SEND_DIRECT_TIERS: Readonly<Record<SendDirectTier, { attemptCap: number; backoffCapMs: number; maxAgeMs: number }>> = {
  conv: { attemptCap: 8, backoffCapMs: 300_000, maxAgeMs: 5 * 60_000 },
  hour: { attemptCap: 18, backoffCapMs: 300_000, maxAgeMs: 3_600_000 },
  hours4: { attemptCap: 17, backoffCapMs: 1_800_000, maxAgeMs: 4 * 3_600_000 },
  notice: { attemptCap: 49, backoffCapMs: 1_800_000, maxAgeMs: 22 * 3_600_000 },
};
const TIER_PORT = 'notify';
const TIER_OP = 'sendDirect';

/** The outbox type of a durable port call. Only notify.sendDirect has tiers; any other op ignores `tier`. */
export function outboxTypeFor(port: string, op: string, tier?: SendDirectTier): string {
  return tier && port === TIER_PORT && op === TIER_OP ? `svc.port.${port}.${op}:${tier}` : `svc.port.${port}.${op}`;
}

/** The enqueue input of a queued port call: the same shape and dedupe key as before (one row per idempotency key), the target stays INTERNAL (never DB:). */
export function tierEnqueueInput(port: string, op: string, tier: SendDirectTier | undefined, input: unknown, key: string): EnqueueInput {
  return { type: outboxTypeFor(port, op, tier), aggregateType: 'ServicePort', aggregateId: key, dedupeKey: `svc.port:${port}.${op}:${key}`, payload: { input, key } };
}

/**
 * Terminal owner answers can never succeed later: the row goes DEAD at once. 400 DIRECT_SEND_STALE (over-age) and 422 DIRECT_SEND_NO_ELIGIBLE_CHANNEL (a stored final answer, the same on every replay under the key).
 * Everything else is rethrown unchanged (retried by the relay), on purpose including 400 DIRECT_SEND_BAD_INPUT: a newer caller against a not-yet-upgraded owner is refused as bad input and succeeds once the owner is upgraded.
 */
export function asNonRetryableOutcome(e: unknown): never {
  if (e instanceof PortError && e.status === 400 && e.code === 'DIRECT_SEND_STALE') throw new NonRetryableOutboxError('DIRECT_SEND_STALE');
  if (e instanceof PortError && e.status === 422 && e.code === 'DIRECT_SEND_NO_ELIGIBLE_CHANNEL') throw new NonRetryableOutboxError('DIRECT_SEND_NO_ELIGIBLE_CHANNEL');
  throw e;
}

/**
 * With no argument: register the four tier policies only. With the outbox, the port, the op and the op's handler: do both for `notify.sendDirect` and
 * nothing for any other op. Idempotent for the policies; each tier handler is registered once per call.
 */
export function registerSendDirectTiers(outbox?: { register(type: string, handler: OutboxHandler): void }, port?: string, op?: string, handler?: OutboxHandler): void {
  const selected = !outbox && port === undefined && op === undefined;
  if (!selected && !(outbox && handler && port === TIER_PORT && op === TIER_OP)) return;
  for (const tier of Object.keys(SEND_DIRECT_TIERS) as SendDirectTier[]) {
    const { attemptCap, backoffCapMs } = SEND_DIRECT_TIERS[tier];
    registerOutboxRetryPolicy(outboxTypeFor(TIER_PORT, TIER_OP, tier), { attemptCap, backoffCapMs });
    if (outbox && handler) outbox.register(outboxTypeFor(TIER_PORT, TIER_OP, tier), async (ev) => { try { await handler(ev); } catch (e) { asNonRetryableOutcome(e); } });
  }
}
