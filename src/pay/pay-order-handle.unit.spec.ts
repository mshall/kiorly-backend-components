import { PayOrderHandle, SURGICAL_FEE_ACCOUNT } from './pay-order.handle';
import { SERVICE_HANDLE_EXPOSURE } from '../service-ports/owner-port-catalogue';
import { SVC } from '../common/ports/service-handles';

/** DEFECT-24: a revenue-assurance fee payment is created, read, posted and reversed by the Pay owner; the marketplace keeps the fee state. */
describe('SVC.payOrder / SVC.raFeeCapture', () => {
  const intent = { id: 'pay_1', status: 'CAPTURED', amountMinor: 3000, currency: 'EGP', purpose: 'SURGICAL_FEE', orderRef: 'fee_1', sub: 'u', refundedMinor: 0, checkoutUrl: 'u', clinicId: 'ra:fee_1', operatingModel: null, merchantId: null };
  const build = (opts: { raFee?: { onCaptured: jest.Mock }; row?: Partial<typeof intent> | null } = {}) => {
    const handlers = new Map<string, (p: { paymentId: string; orderRef: string; amountMinor: number }) => Promise<void>>();
    const created: Array<Record<string, unknown>> = [];
    const pay = { onOrderCaptured: (k: string, f: never) => handlers.set(k, f), createOrderIntent: jest.fn(async (i: Record<string, unknown>) => ({ ...intent, status: 'CREATED', ...i, id: 'pay_new' })) };
    const ledgerTx = { findUnique: jest.fn(async () => null), create: jest.fn(async (a: Record<string, unknown>) => { created.push(a); return a; }) };
    const tx = { paymentIntent: { findUnique: jest.fn(async () => (opts.row === null ? null : { ...intent, ...opts.row })) }, ledgerTx };
    const prisma = { paymentIntent: tx.paymentIntent, $transaction: async (fn: (t: unknown) => unknown) => fn(tx) };
    const h = new PayOrderHandle({ get: () => pay } as never, prisma as never, opts.raFee as never);
    h.onModuleInit();
    return { h, handlers, pay, created, ledgerTx };
  };

  it('is exposed on the provider with keyed commands, strict and fail closed', () => {
    const ex = SERVICE_HANDLE_EXPOSURE.payOrder; expect(ex.zone).toBe('PROVIDER'); expect(ex.read).toEqual(['getIntent', 'getPaymentLink']); expect(ex.command).toEqual(['createOrderIntent', 'postFeeReceived', 'reverseFeeLedger', 'createPaymentLink', 'cancelPaymentLink']); expect(ex.soft).toBeUndefined();
    expect(ex.wire!.createOrderIntent([{ orderRef: 'fee_1', amountMinor: 3000, collectedMinor: 2000 }]).businessKey).toBe('ra-fee-checkout:fee_1:3000:2000');
    expect(ex.wire!.createOrderIntent([{ orderRef: 'fee_1', amountMinor: 3000 }]).businessKey).toBe('ra-fee-checkout:fee_1:3000:0');
    expect(ex.wire!.postFeeReceived([{ feeId: 'fee_1', paymentId: 'pay_1' }]).businessKey).toBe('ra-fee:fee_1:pay_1');
    expect(ex.wire!.reverseFeeLedger([{ ledgerKey: 'ra-fee:fee_1:pay_1' }]).businessKey).toBe('ra-fee-reverse:ra-fee:fee_1:pay_1');
    expect(() => ex.wire!.createOrderIntent([{}])).toThrow(); expect(() => ex.wire!.postFeeReceived([{ feeId: 'f' }])).toThrow(); expect(() => ex.wire!.reverseFeeLedger([{}])).toThrow();
    const cap = SERVICE_HANDLE_EXPOSURE.raFeeCapture; expect(cap.zone).toBe('MARKETPLACE'); expect(cap.command).toEqual(['onCaptured']); expect(cap.wire!.onCaptured([{ paymentId: 'pay_1' }]).businessKey).toBe('ra-fee-captured:pay_1');
    expect(SVC.payOrder).toBeDefined(); expect(SVC.raFeeCapture).toBeDefined();
  });

  it('opens only a fee checkout, as SURGICAL_FEE, and returns the view the marketplace needs', async () => {
    const { h, pay } = build();
    const v = await h.createOrderIntent({ orderRef: 'fee_1', sub: 'u', partnerId: 'ra:fee_1', amountMinor: 3000, currency: 'EGP' });
    expect(pay.createOrderIntent).toHaveBeenCalledWith(expect.objectContaining({ purpose: 'SURGICAL_FEE', orderRef: 'fee_1', partnerId: 'ra:fee_1', amountMinor: 3000 }));
    expect(v).toMatchObject({ id: 'pay_new', amountMinor: 3000, currency: 'EGP' });
    await expect(h.createOrderIntent({ orderRef: 'ph_1', sub: 'u', partnerId: 'ph:1', amountMinor: 1, currency: 'EGP' })).rejects.toMatchObject({ response: { code: 'PAY_ORDER_NOT_FEE' } });
  });

  it('a capture is reported to the marketplace; the fee legs are posted only when it applied the money, and a failure rejects so the outbox retries', async () => {
    const raFee = { onCaptured: jest.fn(async () => ({ applied: true })) };
    const { handlers, created } = build({ raFee });
    await handlers.get('SURGICAL_FEE')!({ paymentId: 'pay_1', orderRef: 'fee_1', amountMinor: 3000 });
    expect(raFee.onCaptured).toHaveBeenCalledWith({ paymentId: 'pay_1', orderRef: 'fee_1', amountMinor: 3000 });
    expect(created).toHaveLength(1); expect(JSON.stringify(created[0])).toContain(SURGICAL_FEE_ACCOUNT); expect(JSON.stringify(created[0])).toContain('ra-fee:fee_1:pay_1');

    const waived = { onCaptured: jest.fn(async () => ({ applied: false })) }; const b = build({ raFee: waived });
    await b.handlers.get('SURGICAL_FEE')!({ paymentId: 'pay_1', orderRef: 'fee_1', amountMinor: 3000 }); expect(b.created).toHaveLength(0); // the money stays held

    const down = { onCaptured: jest.fn(async () => { throw Object.assign(new Error('down'), { status: 503 }); }) }; const c = build({ raFee: down });
    await expect(c.handlers.get('SURGICAL_FEE')!({ paymentId: 'pay_1', orderRef: 'fee_1', amountMinor: 3000 })).rejects.toThrow('down'); expect(c.created).toHaveLength(0);
    await expect(build().handlers.get('SURGICAL_FEE')!({ paymentId: 'pay_1', orderRef: 'fee_1', amountMinor: 3000 })).rejects.toThrow(/not bound/);
  });

  it('postFeeReceived refuses a payment that is not a captured payment of this fee for this amount and is a replay-safe single posting', async () => {
    await expect(build({ row: null }).h.postFeeReceived({ feeId: 'fee_1', paymentId: 'pay_1', amountMinor: 3000 })).rejects.toMatchObject({ response: { code: 'RA_PAYMENT_NOT_FOR_FEE' } });
    await expect(build({ row: { status: 'CREATED' } }).h.postFeeReceived({ feeId: 'fee_1', paymentId: 'pay_1', amountMinor: 3000 })).rejects.toMatchObject({ response: { code: 'RA_PAYMENT_NOT_FOR_FEE' } });
    await expect(build({ row: { orderRef: 'other' } }).h.postFeeReceived({ feeId: 'fee_1', paymentId: 'pay_1', amountMinor: 3000 })).rejects.toMatchObject({ response: { code: 'RA_PAYMENT_NOT_FOR_FEE' } });
    await expect(build().h.postFeeReceived({ feeId: 'fee_1', paymentId: 'pay_1', amountMinor: 2999 })).rejects.toMatchObject({ response: { code: 'RA_PAYMENT_MISMATCH' } });
    const ok = build(); await expect(ok.h.postFeeReceived({ feeId: 'fee_1', paymentId: 'pay_1', amountMinor: 3000 })).resolves.toEqual({ ledgerKey: 'ra-fee:fee_1:pay_1', posted: true });
    ok.ledgerTx.findUnique.mockResolvedValueOnce({ id: 'x' } as never); await expect(ok.h.postFeeReceived({ feeId: 'fee_1', paymentId: 'pay_1', amountMinor: 3000 })).resolves.toMatchObject({ posted: false });
  });

  it('reverses only fee postings', async () => {
    await expect(build().h.reverseFeeLedger({ ledgerKey: 'deposit:b1' })).rejects.toMatchObject({ response: { code: 'PAY_ORDER_NOT_FEE' } });
  });
});
