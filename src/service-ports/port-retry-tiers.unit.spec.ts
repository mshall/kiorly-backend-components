import { PortError, PortUnavailableError } from './port-contract';
import { NonRetryableOutboxError, clearOutboxRetryPoliciesForTest, retryDelayMs, retryPolicyFor } from '../outbox/outbox-retry-policy';
import {
  SEND_DIRECT_TIERS,
  type SendDirectTier,
  asNonRetryableOutcome,
  outboxTypeFor,
  registerSendDirectTiers,
  tierEnqueueInput,
} from './port-retry-tiers';

const BASE = { maxAttempts: 8 };
const TIERS = Object.keys(SEND_DIRECT_TIERS) as SendDirectTier[];

/** Offset of the LAST attempt from the first one: the sum of the delays after attempts 1 .. cap-1. */
function lastAttemptOffsetMs(type: string, jitter: boolean, rng: () => number): number {
  const p = retryPolicyFor(type, BASE);
  let t = 0;
  for (let k = 1; k < p.attemptCap; k++) t += retryDelayMs(p, k, jitter, rng);
  return t;
}

describe('P12-02-4b tier table (revision 5, recomputed by W948)', () => {
  beforeEach(() => registerSendDirectTiers());
  afterEach(() => clearOutboxRetryPoliciesForTest());

  it('has exactly the four tiers with the reviewed numbers', () => {
    expect(TIERS.sort()).toEqual(['conv', 'hour', 'hours4', 'notice']);
    expect(SEND_DIRECT_TIERS.conv).toMatchObject({ attemptCap: 8, backoffCapMs: 300_000, maxAgeMs: 5 * 60_000 });
    expect(SEND_DIRECT_TIERS.hour).toMatchObject({ attemptCap: 18, backoffCapMs: 300_000, maxAgeMs: 3_600_000 });
    expect(SEND_DIRECT_TIERS.hours4).toMatchObject({ attemptCap: 17, backoffCapMs: 1_800_000, maxAgeMs: 4 * 3_600_000 });
    expect(SEND_DIRECT_TIERS.notice).toMatchObject({ attemptCap: 49, backoffCapMs: 1_800_000, maxAgeMs: 22 * 3_600_000 });
  });

  it('the conv tier IS the default policy (the 4 minute fallback is the same numbers)', () => {
    expect(retryPolicyFor(outboxTypeFor('notify', 'sendDirect', 'conv'), BASE)).toMatchObject({ attemptCap: 8, backoffCapMs: 300_000 });
  });

  it.each([
    ['conv', 254_000], ['hour', 3_210_000], ['hours4', 12_846_000], ['notice', 70_446_000],
  ] as const)('%s: the no-jitter last attempt falls %i ms after the first (formula, W948 figures)', (tier, expected) => {
    expect(lastAttemptOffsetMs(outboxTypeFor('notify', 'sendDirect', tier), false, () => 1)).toBe(expected);
  });

  describe.each(['off (no jitter)', 'lease (jitter on)'] as const)('two-sided tier test, delivery mode %s', (mode) => {
    const jitter = mode.startsWith('lease');
    it.each(TIERS)('%s: (a) no-jitter maximum <= 90 % of the max age, (b) mean (x0.75) >= 40 % of it', (tier) => {
      const type = outboxTypeFor('notify', 'sendDirect', tier);
      const maxAge = SEND_DIRECT_TIERS[tier].maxAgeMs;
      const worst = lastAttemptOffsetMs(type, false, () => 1); // a retry never falls past the age
      expect(worst).toBeLessThanOrEqual(0.9 * maxAge);
      // lease mode: equal jitter has mean 0.75 x the no-jitter value (rng 0.5); off mode: no jitter, the mean is the maximum
      const mean = jitter ? lastAttemptOffsetMs(type, true, () => 0.5) : worst;
      expect(mean).toBeGreaterThanOrEqual(0.4 * maxAge);
      if (jitter) expect(lastAttemptOffsetMs(type, true, () => 1)).toBe(worst); // jitter only ever shortens a delay
    });
  });

  it('mutation guard: one tier\'s policy never applies to another type', () => {
    expect(retryPolicyFor('svc.port.notify.sendDirect:notice', BASE).attemptCap).toBe(49);
    expect(retryPolicyFor('svc.port.notify.sendDirect', BASE).attemptCap).toBe(8); // the bare op type is not a tier
    expect(retryPolicyFor('svc.port.booking.hold', BASE).attemptCap).toBe(8);
    expect(retryPolicyFor('svc.port.notify.sendDirect:hour', BASE).attemptCap).not.toBe(retryPolicyFor('svc.port.notify.sendDirect:hours4', BASE).attemptCap);
  });
});

describe('outbox type naming and registration', () => {
  it('without a tier the type is the existing one (default behaviour unchanged)', () => {
    expect(outboxTypeFor('booking', 'hold')).toBe('svc.port.booking.hold');
    expect(outboxTypeFor('notify', 'sendDirect')).toBe('svc.port.notify.sendDirect');
  });
  it('a tier is honoured for notify.sendDirect only; any other op ignores it', () => {
    expect(outboxTypeFor('notify', 'sendDirect', 'hour')).toBe('svc.port.notify.sendDirect:hour');
    expect(outboxTypeFor('booking', 'hold', 'hour')).toBe('svc.port.booking.hold');
  });
  it('registerSendDirectTiers is idempotent and registers each tier handler once, for notify.sendDirect only', () => {
    const calls: string[] = [];
    const outbox = { register: (t: string) => { calls.push(t); } };
    const h = async () => undefined;
    registerSendDirectTiers(outbox as any, 'booking', 'hold', h);
    expect(calls).toEqual([]);
    registerSendDirectTiers(outbox as any, 'notify', 'sendDirect', h);
    expect(calls.sort()).toEqual(['svc.port.notify.sendDirect:conv', 'svc.port.notify.sendDirect:hour', 'svc.port.notify.sendDirect:hours4', 'svc.port.notify.sendDirect:notice']);
    registerSendDirectTiers(); // no outbox: policies only, no throw
    clearOutboxRetryPoliciesForTest();
  });
});

describe('B1: tier types never carry a DB: target (the cross-database pass is unaffected)', () => {
  it.each(TIERS)('%s: the enqueue input has the INTERNAL target', (tier) => {
    const e = tierEnqueueInput('notify', 'sendDirect', tier, { purpose: 'X' }, 'key-1');
    expect(e.type).toBe(`svc.port.notify.sendDirect:${tier}`);
    expect(e.target ?? 'INTERNAL').toBe('INTERNAL');
    expect(String(e.target ?? '')).not.toMatch(/^DB:/);
    expect(e.dedupeKey).toBe('svc.port:notify.sendDirect:key-1'); // same key shape as today: one row per idempotency key across tiers
    expect(e.aggregateId).toBe('key-1');
  });
});

describe('stale = DEAD at once: the handler maps 400 DIRECT_SEND_STALE to the non-retryable signal', () => {
  it('maps exactly that answer; everything else is rethrown unchanged', () => {
    expect(() => asNonRetryableOutcome(new PortError(400, 'DIRECT_SEND_STALE'))).toThrow(NonRetryableOutboxError);
    const other = new PortError(400, 'DIRECT_SEND_BAD_INPUT');
    expect(() => asNonRetryableOutcome(other)).toThrow(other);
    const down = new PortUnavailableError('PORT_5XX');
    expect(() => asNonRetryableOutcome(down)).toThrow(down);
    const plain = new Error('x');
    expect(() => asNonRetryableOutcome(plain)).toThrow(plain);
  });

  it('needs BOTH the 400 status and the code: a 503 or 429 that carries DIRECT_SEND_STALE stays retryable', () => {
    for (const status of [503, 429, 500]) {
      const e = new PortError(status, 'DIRECT_SEND_STALE');
      let thrown: unknown;
      try { asNonRetryableOutcome(e); } catch (x) { thrown = x; }
      expect(thrown).toBe(e);
      expect(thrown).not.toBeInstanceOf(NonRetryableOutboxError);
    }
    const other = new PortError(400, 'OTHER');
    let thrown: unknown;
    try { asNonRetryableOutcome(other); } catch (x) { thrown = x; }
    expect(thrown).toBe(other);
    expect(thrown).not.toBeInstanceOf(NonRetryableOutboxError);
  });
});
