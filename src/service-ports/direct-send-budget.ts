import type { RateLimiter } from '../common/rate-limit';
import { DIRECT_SEND_ERROR, resolveDirectSendBudgets, type DirectSendBudgets, type DirectSendOp } from '../common/ports/direct-send-port';
import { PortError } from './port-contract';

const MIN = 60_000, HOUR = 3_600_000, DAY = 86_400_000;
export interface DirectSendBudgetRequest { op: DirectSendOp; purpose: string; caller: string; /** keyed hash of the recipient (the hub's `addressHash`), never an address */ recipientHash: string }
export interface DirectSendBudgetOptions { /** config values; they may only LOWER a budget, the code ceilings win (see `resolveDirectSendBudgets`) */ budgets?: Partial<Record<keyof DirectSendBudgets, number>> }
interface Scope { key: string; limit: number; windowMs: number }

const rateLimited = (retryAfterSec: number) => new PortError(429, DIRECT_SEND_ERROR.RATE_LIMITED, 'rate limited', { retryAfterSec }, undefined, false);

/**
 * Abuse budgets of notify.sendDirect and notify.sendSecure (design section 2.9, W948 R3 and N1). Runs INSIDE the claimed idempotent run, so a replayed stored answer never reaches it and three
 * transport attempts of one call spend one unit per scope. Order, built only from `blocked()` (peek) and `hit()` (atomic spend):
 *   1. peek the first-seen key (sendSecure only): blocked means the recipient was already seen this hour;
 *   2. peek EVERY scope (and the distinct-recipient counter when the recipient is new): any blocked scope is a 429 `cacheable:false` and NOTHING has been spent;
 *   3. only now spend: the scopes, then the distinct-recipient counter, then the first-seen key LAST, so a number is never marked seen by a request that was refused.
 * A `hit()` refused after its peek passed (two requests racing; `hit` is atomic) on a budget scope is also a 429 `cacheable:false`; scopes already spent by that request are over-counted by
 * one unit, accepted. A refused first-seen `hit()` means "already seen" (two racing requests for one new number): it is not an error (N1).
 * Keys are keyed hashes and counters only: no address, no code.
 */
export async function spendDirectSendBudget(limiter: RateLimiter, r: DirectSendBudgetRequest, o: DirectSendBudgetOptions = {}): Promise<{ newRecipient: boolean }> {
  const b = resolveDirectSendBudgets(r.op, o.budgets);
  const p = `ds:${r.op}`;
  const scopes: Scope[] = [
    { key: `${p}:rp:${r.purpose}:${r.recipientHash}:h`, limit: b.perRecipientPurposePerHour, windowMs: HOUR },
    ...(b.perRecipientPurposePerDay ? [{ key: `${p}:rp:${r.purpose}:${r.recipientHash}:d`, limit: b.perRecipientPurposePerDay, windowMs: DAY }] : []),
    { key: `${p}:ra:${r.recipientHash}:d`, limit: b.perRecipientAllPurposesPerDay, windowMs: DAY },
    { key: `${p}:cp:${r.caller}:${r.purpose}:m`, limit: b.perCallerPerMinute, windowMs: MIN },
    ...(b.globalPerHour ? [{ key: `${p}:g:${r.caller}:${r.purpose}:h`, limit: b.globalPerHour, windowMs: HOUR }] : []),
    { key: `${p}:g:${r.caller}:${r.purpose}:d`, limit: b.globalPerDay, windowMs: DAY },
  ];
  const firstKey = b.newRecipientsPerHour ? `first:${r.purpose}:${r.caller}:${r.recipientHash}` : undefined;
  const newScope: Scope | undefined = b.newRecipientsPerHour ? { key: `new:${r.purpose}:${r.caller}`, limit: b.newRecipientsPerHour, windowMs: HOUR } : undefined;

  // 1 + 2: peek only
  const seen = firstKey ? !(await limiter.blocked(firstKey, 1, HOUR)).ok : true;
  const isNew = !!firstKey && !seen;
  for (const s of [...scopes, ...(isNew && newScope ? [newScope] : [])]) {
    const res = await limiter.blocked(s.key, s.limit, s.windowMs);
    if (!res.ok) throw rateLimited(res.retryAfterSec);
  }
  // 3: spend, first-seen key last
  for (const s of scopes) { const res = await limiter.hit(s.key, s.limit, s.windowMs); if (!res.ok) throw rateLimited(res.retryAfterSec); }
  if (isNew && newScope) { const res = await limiter.hit(newScope.key, newScope.limit, newScope.windowMs); if (!res.ok) throw rateLimited(res.retryAfterSec); }
  // refused = already seen (a racing request won): not an error, and NOT a new recipient for this request. The `new:` counter may over-count by the number of losing racers (conservative, accepted).
  const won = isNew && firstKey ? (await limiter.hit(firstKey, 1, HOUR)).ok : false;
  return { newRecipient: isNew && won };
}
