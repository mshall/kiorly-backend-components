import { HttpPortTransport, parseRetryAfter, DEADLINE_HEADER } from './http-port-transport';
import { PORT_DEFS } from './port-definitions';
import { PortUnavailableError } from './port-contract';

const env = { SEPARATION_PEER_PROVIDER_URL: 'http://provider.test', SEPARATION_PORT_SECRET: 'unit-test-secret-0123456789abcdef', SEPARATION_PORT_CALLER: 'marketplace' };
const res = (body: unknown, status = 200, headers: Record<string, string> = {}) => ({ status, text: async () => JSON.stringify(body), headers: { get: (k: string) => headers[k.toLowerCase()] ?? null } }) as unknown as Response;
const mk = (f: unknown, o: Record<string, unknown> = {}) => {
  const sleeps: number[] = [];
  const t = new HttpPortTransport({ env, fetchImpl: f as never, sleep: async (ms: number) => { sleeps.push(ms); }, random: () => 1, ...o } as never);
  return { t, sleeps };
};

describe('port transport hardening (AH-C5 F3, F6)', () => {
  beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(1_000_000); });
  afterEach(() => jest.useRealTimers());

  describe('full jitter', () => {
    it('waits random()*cap: 0 for random 0, near the exponential cap for random ~1, never above 150 then 300', async () => {
      const f = jest.fn(async () => res({}, 503));
      const hi = mk(f, { random: () => 0.999 }), lo = mk(f, { random: () => 0 });
      await expect(hi.t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_5XX' });
      await expect(lo.t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_5XX' });
      expect(hi.sleeps).toEqual([149, 299]);
      expect(lo.sleeps).toEqual([0, 0]);
    });
  });

  describe('Retry-After', () => {
    it('parses seconds and HTTP dates, ignores junk', () => {
      expect(parseRetryAfter('2', 0)).toBe(2000);
      expect(parseRetryAfter(new Date(5000).toUTCString(), 1000)).toBe(4000);
      expect(parseRetryAfter(new Date(0).toUTCString(), 1000)).toBe(0);
      for (const v of [undefined, null, '', 'soon', '-3']) expect(parseRetryAfter(v as never, 0)).toBeUndefined();
    });
    it('429 is not retried sooner than Retry-After, even when the jitter says 0', async () => {
      const f = jest.fn(async (): Promise<Response> => (f.mock.calls.length < 2 ? res({}, 429, { 'retry-after': '2' }) : res({ result: { ok: 1 } })));
      const { t, sleeps } = mk(f, { random: () => 0 });
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).resolves.toEqual({ ok: 1 });
      expect(sleeps).toEqual([2000]);
    });
    it('a Retry-After above the cap ends the retries without sleeping', async () => {
      const f = jest.fn(async () => res({}, 503, { 'retry-after': '120' }));
      const { t, sleeps } = mk(f);
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_5XX' });
      expect(f).toHaveBeenCalledTimes(1); expect(sleeps).toEqual([]);
    });
    it('Retry-After on a 500 is ignored (only 429 and 503 honour it)', async () => {
      const f = jest.fn(async () => res({}, 500, { 'retry-after': '5' }));
      const { t, sleeps } = mk(f, { random: () => 0 });
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toBeInstanceOf(PortUnavailableError);
      expect(sleeps).toEqual([0, 0]);
    });
  });

  describe('deadline budget', () => {
    it('stops retrying when the next wait would pass the total deadline, and sends the remaining budget', async () => {
      const heads: string[] = [];
      const f = jest.fn(async (_u: string, init: RequestInit) => { heads.push((init.headers as Record<string, string>)[DEADLINE_HEADER]); jest.setSystemTime(Date.now() + 3000); return res({}, 503); });
      const { t } = mk(f, { random: () => 0.999 }); // quote timeout 4000 -> default budget 8000
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_5XX' });
      expect(heads).toEqual(['4000', '4000', '2000']); // third attempt is capped by what is left
      expect(f).toHaveBeenCalledTimes(3);
    });
    it('a spent budget makes no further attempt (explicit small deadline)', async () => {
      const f = jest.fn(async () => { jest.setSystemTime(Date.now() + 500); return res({}, 503); });
      const { t } = mk(f, { deadlineMs: 400 });
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_5XX' });
      expect(f).toHaveBeenCalledTimes(1);
    });
    it('deadlineMs may be a function of the op timeout', async () => {
      const f = jest.fn(async () => res({}, 503));
      const seen: number[] = [];
      const { t } = mk(f, { deadlineMs: (ms: number) => { seen.push(ms); return ms * 10; } });
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toBeInstanceOf(PortUnavailableError);
      expect(seen).toEqual([4000]);
    });
  });

  describe('per-port retry budget', () => {
    it('a drained bucket fails fast (one attempt) and a success refunds tokens', async () => {
      let healthy = false;
      const f = jest.fn(async () => (healthy ? res({ result: 1 }) : res({}, 503)));
      const { t } = mk(f, { retryBudget: { max: 2, perSuccess: 0.5 }, breakerThreshold: 1000 });
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toBeInstanceOf(PortUnavailableError); // spends 2 tokens (2 retries)
      expect(f).toHaveBeenCalledTimes(3); expect(t.retryTokens('booking')).toBe(0);
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toBeInstanceOf(PortUnavailableError);
      expect(f).toHaveBeenCalledTimes(4); // no retry at all
      healthy = true;
      await t.call(PORT_DEFS.booking, 'quote', {}); await t.call(PORT_DEFS.booking, 'quote', {});
      expect(t.retryTokens('booking')).toBe(1);
    });
    it('budgets are per port, and retryBudget:false restores unlimited retries', async () => {
      const f = jest.fn(async () => res({}, 503));
      const { t } = mk(f, { retryBudget: { max: 1, perSuccess: 0 }, breakerThreshold: 1000 });
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toBeInstanceOf(PortUnavailableError);
      expect(t.retryTokens('booking')).toBe(0); expect(t.retryTokens('notify')).toBe(1);
      f.mockClear();
      const off = mk(f, { retryBudget: false, breakerThreshold: 1000 });
      for (let n = 0; n < 5; n++) await expect(off.t.call(PORT_DEFS.booking, 'quote', {})).rejects.toBeInstanceOf(PortUnavailableError);
      expect(f).toHaveBeenCalledTimes(15);
    });
  });

  describe('REQUEST_IN_FLIGHT', () => {
    it('is retried with the SAME key and succeeds when the first call finishes; the breaker never counts it', async () => {
      const keys: string[] = [];
      const f = jest.fn(async (_u: string, init: RequestInit): Promise<Response> => { keys.push((init.headers as Record<string, string>)['idempotency-key']); return f.mock.calls.length < 3 ? res({ code: 'REQUEST_IN_FLIGHT' }, 409) : res({ result: { held: true } }); });
      const { t } = mk(f, { breakerThreshold: 1 });
      await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'hold:bk1')).resolves.toEqual({ held: true });
      expect(keys).toEqual(['hold:bk1', 'hold:bk1', 'hold:bk1']);
      expect(t.breaker('booking', 'write').state).toBe('closed');
    });
    it('still running after all attempts: UNCERTAIN PortUnavailableError (503 PORT_IN_FLIGHT), not a definitive 409', async () => {
      const f = jest.fn(async () => res({ code: 'REQUEST_IN_FLIGHT' }, 409));
      const { t } = mk(f);
      const e = await t.call(PORT_DEFS.booking, 'hold', {}, 'k').catch((x) => x);
      expect(e).toBeInstanceOf(PortUnavailableError);
      expect(e).toMatchObject({ status: 503, code: 'PORT_IN_FLIGHT', uncertain: true });
      expect(f).toHaveBeenCalledTimes(3);
    });
    it('other 409s (SLOT_TAKEN, IDEMPOTENCY_KEY_REUSED, REPLAYED) stay definitive and are not retried', async () => {
      for (const code of ['SLOT_TAKEN', 'IDEMPOTENCY_KEY_REUSED', 'REPLAYED']) {
        const f = jest.fn(async () => res({ code }, 409));
        await expect(mk(f).t.call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ status: 409, code });
        expect(f).toHaveBeenCalledTimes(1);
      }
    });
    it('a keyless (read) call that gets REQUEST_IN_FLIGHT treats it as the definitive 409 it always was', async () => {
      const f = jest.fn(async () => res({ code: 'REQUEST_IN_FLIGHT' }, 409));
      await expect(mk(f).t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ status: 409, code: 'REQUEST_IN_FLIGHT' });
      expect(f).toHaveBeenCalledTimes(1);
    });
  });

  describe('breaker per op class', () => {
    const failing = jest.fn(async () => res({}, 503));
    it('default scope "port" is unchanged: reads and writes share one breaker', async () => {
      const { t } = mk(failing, { retries: 0, breakerThreshold: 1 });
      await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ code: 'PORT_5XX' });
      await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_CIRCUIT_OPEN' });
      expect(t.breaker('booking', 'read')).toBe(t.breaker('booking', 'write'));
    });
    it('scope "op-class": a failing write does not open the circuit for reads, and vice versa; also via env', async () => {
      for (const o of [{ breakerScope: 'op-class' }, { env: { ...env, SEPARATION_PORT_BREAKER_SCOPE: 'op-class' } }]) {
        const f = jest.fn(async (u: string) => (u.endsWith('/hold') ? res({}, 503) : res({ result: 'read ok' })));
        const { t } = mk(f, { retries: 0, breakerThreshold: 1, ...o });
        await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ code: 'PORT_5XX' });
        await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ code: 'PORT_CIRCUIT_OPEN' });
        await expect(t.call(PORT_DEFS.booking, 'quote', {})).resolves.toBe('read ok');
        expect(t.breaker('booking', 'write').state).toBe('open'); expect(t.breaker('booking', 'read').state).toBe('closed');
      }
    });
  });

  it('defaults keep existing behaviour: 503 x2 then success within one call, no deadline cut for fast failures', async () => {
    const f = jest.fn(async (): Promise<Response> => (f.mock.calls.length < 3 ? res({}, 503) : res({ result: 'ok' })));
    const { t } = mk(f);
    await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'k')).resolves.toBe('ok');
    expect(f).toHaveBeenCalledTimes(3);
  });
});
