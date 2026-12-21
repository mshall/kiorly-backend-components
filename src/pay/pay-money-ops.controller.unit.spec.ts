import 'reflect-metadata';
import { PayMoneyOpsController } from './pay-money-ops.controller';

const meta = (k: string, target: object, prop?: string) => (prop ? Reflect.getMetadata(k, target, prop) : Reflect.getMetadata(k, target));

describe('PayMoneyOpsController (the two money routes moved out of OpsController)', () => {
  const audit: unknown[] = []; const refunds: Array<[string, Record<string, unknown>]> = []; const days: Date[] = [];
  const ctl = new PayMoneyOpsController(
    { refund: async (id: string, o: Record<string, unknown>) => { refunds.push([id, o]); return { id: 'rf_1', status: 'SETTLED' }; }, reconcileDaily: async (d: Date) => { days.push(d); return { id: 'run_1', discrepancies: [] }; } } as never,
    { auditLog: { create: async (a: unknown) => { audit.push(a); } } } as never,
  );
  const u = { sub: 'sub_ops', roles: ['ops_admin'] } as never;

  it('keeps the route shape: POST /admin/payments/refund and POST /admin/reconciliation/psp/run', () => {
    expect(meta('path', PayMoneyOpsController)).toBe('admin');
    expect(meta('path', PayMoneyOpsController.prototype.refund)).toBe('payments/refund');
    expect(meta('path', PayMoneyOpsController.prototype.reconcilePsp)).toBe('reconciliation/psp/run');
    expect(meta('method', PayMoneyOpsController.prototype.refund)).toBe(1); // POST
    expect(meta('method', PayMoneyOpsController.prototype.reconcilePsp)).toBe(1);
  });

  it('writes the audit row, then refunds with the route idempotency key (same body gives the same key, so a replay answers the first result)', async () => {
    const body = { paymentId: 'pay_1', reason: 'goodwill', amountMinor: 20000 };
    const a = await ctl.refund(u, body as never); await ctl.refund(u, body as never);
    expect(a).toEqual({ id: 'rf_1', status: 'SETTLED' });
    expect(audit[0]).toMatchObject({ data: { actor: 'sub_ops', action: 'pay.ops_refund', resource: 'PaymentIntent', resourceId: 'pay_1' } });
    expect(refunds[0][1]).toEqual({ reason: 'OPS:goodwill', amountMinor: 20000, idempotencyKey: 'ops-refund:pay_1:20000:goodwill' });
    expect(refunds[1][1].idempotencyKey).toBe(refunds[0][1].idempotencyKey);
    await ctl.refund(u, { paymentId: 'pay_1', reason: 'full' } as never);
    expect(refunds[2][1].idempotencyKey).toBe('ops-refund:pay_1:full:full');
  });

  it('reconcile runs for the given date (default today)', async () => {
    await ctl.reconcilePsp('2026-12-01'); await ctl.reconcilePsp();
    expect(days[0].toISOString().slice(0, 10)).toBe('2026-12-01');
    expect(Math.abs(days[1].getTime() - Date.now())).toBeLessThan(5000);
  });
});
