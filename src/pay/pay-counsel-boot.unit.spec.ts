import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { PayService } from './pay.service';
import { PAYOUT_GATE_UNBOUND } from '../common/counsel-source-binding';
import { unavailable } from '../common/errors';

/**
 * AH-C2 P12-23 (finding F-4), failing-first reproduction. Real mode with no counsel source bound used to let the Pay owner boot and pay out with no counsel check
 * (`@Optional` PAYOUT_ROUTE_GATE_PORT: absent = nothing blocked). The owner must now FAIL BOOT instead. Mock/test mode stays unchanged.
 * `PayService` is built positionally: `routeGate` is the 13th parameter, the counsel source the 15th.
 */
describe('P12-23 Pay owner boot assertion (counsel source)', () => {
  const outbox = { enqueue: async () => undefined, register: () => undefined };
  const mk = (routeGate?: unknown, source?: unknown) => {
    const args: unknown[] = [{}, {}, outbox, {}, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, routeGate, undefined, source];
    return new (PayService as any)(...args) as PayService;
  };
  const gate = { blockedReason: async () => null };
  const replica = { sourceKind: 'REPLICA', read: async () => ({ state: 'OK', row: null }) };
  const saved = process.env.PAYMENT_MODE;
  afterEach(() => { if (saved === undefined) delete process.env.PAYMENT_MODE; else process.env.PAYMENT_MODE = saved; });

  describe('real mode', () => {
    beforeEach(() => { process.env.PAYMENT_MODE = 'real'; });
    it('REPRO F-4: no gate and no counsel source: boot fails', () => { expect(() => mk().onModuleInit()).toThrow(/counsel/i); });
    it('a payout gate without a counsel source: boot fails', () => { expect(() => mk(gate).onModuleInit()).toThrow(/counsel/i); });
    it('a counsel source without the payout gate: boot fails', () => { expect(() => mk(undefined, replica).onModuleInit()).toThrow(/counsel/i); });
    it('C3: a source of an unexpected sourceKind does not satisfy the assertion', () => {
      expect(() => mk(gate, { sourceKind: 'ANYTHING', read: async () => ({ state: 'OK', row: null }) }).onModuleInit()).toThrow(/counsel/i);
    });
    it('C3: an empty shell with only a read function is not a bound source', () => { expect(() => mk(gate, { read: async () => undefined }).onModuleInit()).toThrow(/counsel/i); });
  });

  describe('mock / test mode is unchanged', () => {
    beforeEach(() => { delete process.env.PAYMENT_MODE; });
    it('boots with nothing bound', () => { expect(() => mk().onModuleInit()).not.toThrow(); });
  });

  /**
   * P12-23 residual C-a (W862/W863): `runPayouts` itself fails closed in real mode with no payout gate bound. `onModuleInit` is deliberately NEVER called here:
   * a service built without lifecycle hooks (test module, manual `new`) must not pay out unchecked.
   */
  describe('C-a runPayouts run-time guard (onModuleInit skipped)', () => {
    const mkRun = (routeGate?: unknown, source?: unknown) => {
      const findMany = jest.fn(async () => []);
      const prisma = { paymentIntent: { findMany }, payout: { count: async () => 0 } };
      const args: unknown[] = [prisma, {}, outbox, {}, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, routeGate, undefined, source];
      return { svc: new (PayService as any)(...args) as PayService, findMany };
    };
    describe('real mode', () => {
      beforeEach(() => { process.env.PAYMENT_MODE = 'real'; });
      it('REFUSES with PAYOUT_GATE_UNBOUND when no gate is bound, before reading any deposit', async () => {
        const { svc, findMany } = mkRun();
        await expect(svc.runPayouts()).rejects.toMatchObject({ status: 503, code: 'PAYOUT_GATE_UNBOUND' });
        expect(findMany).not.toHaveBeenCalled();
      });
      it('refuses in every call shape (Date, options object)', async () => {
        const { svc } = mkRun();
        await expect(svc.runPayouts(new Date())).rejects.toMatchObject({ code: 'PAYOUT_GATE_UNBOUND' });
        await expect(svc.runPayouts({ clinicId: 'c1', now: new Date() })).rejects.toMatchObject({ code: 'PAYOUT_GATE_UNBOUND' });
      });
      it('a counsel source alone does not satisfy the run-time guard', async () => {
        const { svc } = mkRun(undefined, replica);
        await expect(svc.runPayouts()).rejects.toMatchObject({ code: 'PAYOUT_GATE_UNBOUND' });
      });
      it('a non-gate object (no blockedReason function) is not a bound gate', async () => {
        const { svc } = mkRun({ blockedReason: 'nope' });
        await expect(svc.runPayouts()).rejects.toMatchObject({ code: 'PAYOUT_GATE_UNBOUND' });
      });
      it('with a gate bound the run proceeds (reads deposits)', async () => {
        const { svc, findMany } = mkRun(gate);
        await expect(svc.runPayouts()).resolves.toMatchObject({ payouts: [] });
        expect(findMany).toHaveBeenCalledTimes(1);
      });
    });
    describe('mock / test mode is unchanged', () => {
      beforeEach(() => { delete process.env.PAYMENT_MODE; });
      it('runs with no gate bound', async () => {
        const { svc, findMany } = mkRun();
        await expect(svc.runPayouts()).resolves.toMatchObject({ payouts: [] });
        expect(findMany).toHaveBeenCalledTimes(1);
      });
    });
  });
});

describe('weekly payout timer gate-refusal logging (Wave 8, P12-23 follow-up)', () => {
  const outbox = { enqueue: async () => undefined, register: () => undefined };
  const gate = { blockedReason: async () => null };
  let captured: Array<{ cb: () => void; ms?: number }> = [];
  let errorSpy: jest.SpyInstance;
  const savedEnv = { ...process.env };
  const flush = () => new Promise<void>((resolve) => { setImmediate(resolve); });

  beforeEach(() => {
    process.env.JOBS_ENABLED = 'true';
    delete process.env.PAYMENT_MODE;
    process.env.PSP_MODE = 'sandbox-fake';
    captured = [];
    errorSpy = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    jest.useFakeTimers({ now: new Date('2026-12-27T06:00:00Z'), doNotFake: ['setInterval', 'clearInterval', 'setImmediate'] });
    jest.spyOn(global, 'setInterval').mockImplementation(((cb: () => void, ms?: number) => {
      captured.push({ cb, ms });
      return { unref: () => {} } as unknown as NodeJS.Timeout;
    }) as typeof setInterval);
  });

  afterEach(() => {
    jest.restoreAllMocks();
    jest.useRealTimers();
    process.env = { ...savedEnv };
  });

  const runWeeklyTick = async (runPayoutsImpl: () => Promise<unknown>, withGate = true) => {
    const prisma = {};
    const args: unknown[] = [prisma, {}, outbox, {}, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, withGate ? gate : undefined, undefined, undefined];
    const svc = new (PayService as any)(...args) as PayService;
    jest.spyOn(svc, 'runPayouts').mockImplementation(runPayoutsImpl as never);
    svc.onModuleInit();
    const hourTimer = captured.filter((c) => c.ms === 3600_000);
    expect(hourTimer.length).toBe(1);
    expect(new Date().getUTCDay()).toBe(0);
    expect(new Date().getUTCHours()).toBe(6);
    hourTimer[0].cb();
    await flush();
    return svc;
  };

  it('logs ERROR with stable code PAYOUT_GATE_UNBOUND when weekly payout run refuses with PAYOUT_GATE_UNBOUND (no error detail leaked, no throw out of tick)', async () => {
    await runWeeklyTick(async () => { throw unavailable(PAYOUT_GATE_UNBOUND, 'internal-owner-detail-must-not-be-logged'); });
    const texts = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(texts.some((m) => m.includes(PAYOUT_GATE_UNBOUND))).toBe(true);
    expect(texts.join(' ')).not.toContain('internal-owner-detail-must-not-be-logged');
  });

  it('logs ERROR with stable generic code PAYOUT_RUN_FAILED for other weekly run errors (still swallowed from timer, no detail leak)', async () => {
    await runWeeklyTick(async () => { throw new Error('db-secret-detail'); });
    const texts = errorSpy.mock.calls.map((c) => String(c[0]));
    expect(texts.some((m) => m.includes('PAYOUT_RUN_FAILED'))).toBe(true);
    expect(texts.join(' ')).not.toContain('db-secret-detail');
  });

  it('logs NO error when gate is bound and weekly run resolves (no behaviour change when gate bound)', async () => {
    await runWeeklyTick(async () => ({ payouts: [{ payoutRef: 'po_1' }] }));
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('does not run payouts outside Sunday 06:00 UTC even when timer ticks', async () => {
    jest.setSystemTime(new Date('2026-12-27T07:00:00Z')); // Sunday 07:00 UTC, not 06:00
    const prisma = {};
    const args: unknown[] = [prisma, {}, outbox, {}, {}, undefined, undefined, undefined, undefined, undefined, undefined, undefined, gate, undefined, undefined];
    const svc = new (PayService as any)(...args) as PayService;
    const rp = jest.spyOn(svc, 'runPayouts').mockResolvedValue({ payouts: [] } as never);
    svc.onModuleInit();
    captured.find((c) => c.ms === 3600_000)!.cb();
    await flush();
    expect(rp).not.toHaveBeenCalled();
  });
});
