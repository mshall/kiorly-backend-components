import { PayService } from './pay.service';
import { PayRefundCreditHandle } from './pay-refund-credit.handle';
import { SERVICE_HANDLE_EXPOSURE } from '../service-ports/owner-port-catalogue';

/** The marketplace outbox row pay.refund_credit_expired is delivered to the Pay owner over the signed port; no Pay logic runs on the marketplace database. */
describe('pay.refund_credit_expired delivery', () => {
  const env = { ...process.env };
  afterEach(() => { process.env = { ...env }; });
  const handlerOf = (port: unknown, local: jest.Mock) => {
    const reg = new Map<string, (e: { payload: unknown }) => Promise<void>>();
    const svc = Object.assign(Object.create(PayService.prototype), { outbox: { register: (t: string, f: never) => reg.set(t, f) }, refundCreditPort: port, refundCreditExpired: local, notifyKiorlyDeposit: jest.fn(), notifyKiorlyPayout: jest.fn() }) as PayService;
    try { svc.onModuleInit(); } catch { /* only the registrations matter */ }
    return reg.get('pay.refund_credit_expired')!;
  };
  const payload = { lotId: 'lot_1', amountMinor: 15000, refundId: 'rf_1' };

  it('remote provider: the handler is a thin caller of the port command and never runs Pay logic locally; a failing port rejects so the outbox retries the row', async () => {
    process.env.SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_REMOTE = 'true';
    const local = jest.fn(); const port = { refundCreditExpired: jest.fn(async () => undefined) };
    await handlerOf(port, local)({ payload }); expect(port.refundCreditExpired).toHaveBeenCalledWith(payload); expect(local).not.toHaveBeenCalled();
    const down = { refundCreditExpired: jest.fn(async () => { throw Object.assign(new Error('down'), { status: 503, code: 'PORT_NETWORK' }); }) };
    await expect(handlerOf(down, local)({ payload })).rejects.toMatchObject({ code: 'PORT_NETWORK' }); expect(local).not.toHaveBeenCalled();
    await expect(handlerOf(undefined, local)({ payload })).rejects.toThrow(/not bound/); expect(local).not.toHaveBeenCalled();
  });
  it('single process or on the provider itself: the handler runs the Pay logic as before', async () => {
    delete process.env.SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_REMOTE;
    const local = jest.fn(async () => undefined); const port = { refundCreditExpired: jest.fn() };
    await handlerOf(port, local)({ payload }); expect(local).toHaveBeenCalledWith(payload); expect(port.refundCreditExpired).not.toHaveBeenCalled();
  });
  it('the port command is keyed by lot, source refund and amount; strict, fail closed; the provider adapter lands on PayService', async () => {
    const ex = SERVICE_HANDLE_EXPOSURE.payRefundCredit; expect(ex.zone).toBe('PROVIDER'); expect(ex.command).toEqual(['refundCreditExpired']); expect(ex.soft).toBeUndefined();
    const w = ex.wire!.refundCreditExpired;
    expect(w([payload]).businessKey).toBe('refund-credit-expired:lot_1:rf_1:15000'); expect(w([{ ...payload }]).businessKey).toBe(w([payload]).businessKey);
    expect(w([{ lotId: 'lot_1', amountMinor: 15000 }]).businessKey).toBe('refund-credit-expired:lot_1:none:15000');
    expect(() => w([{ amountMinor: 1 }])).toThrow();
    const refund = jest.fn(async () => 'ok'); const h = new PayRefundCreditHandle({ get: () => ({ refundCreditExpired: refund }) } as never);
    await expect(h.refundCreditExpired(payload)).resolves.toBe('ok'); expect(refund).toHaveBeenCalledWith(payload);
  });
});
