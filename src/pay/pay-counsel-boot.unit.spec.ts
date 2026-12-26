import 'reflect-metadata';
import { PayService } from './pay.service';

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
