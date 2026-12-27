import {
  NonRetryableOutboxError,
  clearOutboxRetryPoliciesForTest,
  outboxAttemptCaps,
  registerOutboxRetryPolicy,
  retryDelayMs,
  retryPolicyFor,
} from './outbox-retry-policy';
import { backoffJitteredMs, backoffMs } from './outbox-claim';

const BASE = { maxAttempts: 8 };

describe('P12-02-4b retryPolicyFor: the one reader of the attempt cap', () => {
  afterEach(() => clearOutboxRetryPoliciesForTest());

  it('an unregistered type gets today\'s policy: the configured cap (default 8) and the 300 s backoff cap', () => {
    expect(retryPolicyFor('svc.port.booking.hold', BASE)).toEqual({ attemptCap: 8, backoffCapMs: 300_000 });
    expect(retryPolicyFor('anything', { maxAttempts: 5 })).toEqual({ attemptCap: 5, backoffCapMs: 300_000 });
  });

  it('a registered type gets its own policy and no other type is touched (per-type isolation)', () => {
    registerOutboxRetryPolicy('t.hour', { attemptCap: 18, backoffCapMs: 300_000 });
    expect(retryPolicyFor('t.hour', BASE).attemptCap).toBe(18);
    expect(retryPolicyFor('t.other', BASE).attemptCap).toBe(8);
    expect(retryPolicyFor('t.hour.suffix', BASE).attemptCap).toBe(8); // exact match, never a prefix
  });

  it('registration is validated: positive integers only, and a conflicting re-registration is refused', () => {
    expect(() => registerOutboxRetryPolicy('t', { attemptCap: 0, backoffCapMs: 300_000 })).toThrow(/attemptCap/);
    expect(() => registerOutboxRetryPolicy('t', { attemptCap: 2.5, backoffCapMs: 300_000 })).toThrow(/attemptCap/);
    expect(() => registerOutboxRetryPolicy('t', { attemptCap: 5, backoffCapMs: 0 })).toThrow(/backoffCapMs/);
    registerOutboxRetryPolicy('t', { attemptCap: 5, backoffCapMs: 1000 });
    registerOutboxRetryPolicy('t', { attemptCap: 5, backoffCapMs: 1000 }); // identical: idempotent
    expect(() => registerOutboxRetryPolicy('t', { attemptCap: 6, backoffCapMs: 1000 })).toThrow(/different policy/);
  });

  it('outboxAttemptCaps lists the fallback and one cap per registered type', () => {
    expect(outboxAttemptCaps(BASE)).toEqual({ fallback: 8, byType: {} });
    registerOutboxRetryPolicy('a', { attemptCap: 18, backoffCapMs: 300_000 });
    registerOutboxRetryPolicy('b', { attemptCap: 49, backoffCapMs: 1_800_000 });
    expect(outboxAttemptCaps({ maxAttempts: 5 })).toEqual({ fallback: 5, byType: { a: 18, b: 49 } });
  });

  it('retryDelayMs with the default policy equals the existing backoff functions byte for byte (default behaviour unchanged)', () => {
    const p = retryPolicyFor('x', BASE);
    for (let a = 0; a <= 12; a++) {
      expect(retryDelayMs(p, a, false)).toBe(backoffMs(a));
      for (const r of [0, 0.25, 0.5, 1]) expect(retryDelayMs(p, a, true, () => r)).toBe(backoffJitteredMs(a, () => r));
    }
  });

  it('a larger backoff cap changes the delay only above the old 300 s cap', () => {
    const p = { attemptCap: 49, backoffCapMs: 1_800_000 };
    expect([1, 2, 8, 9, 10, 11, 12].map((a) => retryDelayMs(p, a, false))).toEqual([2000, 4000, 256_000, 512_000, 1_024_000, 1_800_000, 1_800_000]);
    expect(retryDelayMs(p, 11, true, () => 0)).toBe(900_000);
    expect(retryDelayMs(p, 11, true, () => 1)).toBe(1_800_000);
  });

  it('NonRetryableOutboxError is an Error with a stable name and a count-only reason code', () => {
    const e = new NonRetryableOutboxError('DIRECT_SEND_STALE');
    expect(e).toBeInstanceOf(Error);
    expect(e.name).toBe('NonRetryableOutboxError');
    expect(e.reason).toBe('DIRECT_SEND_STALE');
    expect(e.message).toBe('DIRECT_SEND_STALE');
  });
});
