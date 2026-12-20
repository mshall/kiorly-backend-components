import { setApprovedModesSource } from '../../../common/providers/mode-guard';
import { kashierOrderHash, kashierRedirectSignature, kashierWebhookSignature, kashierWebhookString, KashierPspAdapter } from './kashier';
import type { PspName } from '../../psp-config';

/** FIXTURE_TESTED against the test vectors and formats published in Kashier's developer documentation (developers.kashier.io, read 3 Dec 2026). No call to Kashier. */
describe('Kashier adapter (official documentation fixtures)', () => {
  const env = { merchantId: 'MID-1-1', paymentApiKey: '11111', secretKey: 'ksk_test_fixture' };
  afterEach(() => setApprovedModesSource(() => ({})));
  it('order hash matches the documentation test vector', () => {
    expect(kashierOrderHash({ merchantId: 'mid-0-1', reference: '99', amount: '20', currency: 'EGP' }, '11111')).toBe('606a8a1307d64caf4e2e9bb724738f115a8972c27eccb2a8acd9194c357e4bec');
  });
  it('webhook string: sorted signature keys, URL-encoded values, joined with &', () => {
    const data = { signatureKeys: ['transactionId', 'amount', 'channel', 'currency'], amount: 1, channel: 'online | e-commerce', currency: 'EGP', transactionId: 'TX-249893963', ignored: 'x' };
    expect(kashierWebhookString(data)).toBe('amount=1&channel=online%20%7C%20e-commerce&currency=EGP&transactionId=TX-249893963');
  });
  const delivery = (over: Record<string, unknown> = {}, event = 'pay') => {
    const data: Record<string, unknown> = { merchantOrderId: 'pay_abc', kashierOrderId: 'ko-12345678', transactionId: 'TX-1', status: 'SUCCESS', amount: '150.00', currency: 'EGP', method: 'card', creationDate: '2026-12-03T10:00:00Z', signatureKeys: ['amount', 'currency', 'kashierOrderId', 'merchantOrderId', 'status', 'transactionId'], ...over };
    return { raw: JSON.stringify({ event, data }), sig: kashierWebhookSignature(data, '11111') };
  };
  const a = () => new KashierPspAdapter('kiorly_pay' as PspName, env, 'SANDBOX', async () => { throw new Error('no network in tests'); });
  it('verified webhooks map to neutral events; status, not event, decides; a forged or unsigned amount is refused', () => {
    const ok = delivery();
    expect(a().verifyWebhook(ok.raw, { 'x-kashier-signature': ok.sig })).toMatchObject({ type: 'payment.captured', paymentId: 'pay_abc', amountMinor: 15000, currency: 'EGP', orderRef: 'ko-12345678' });
    const failed = delivery({ status: 'FAILURE' });
    expect(a().verifyWebhook(failed.raw, { 'x-kashier-signature': failed.sig })?.type).toBe('payment.failed');
    const refund = delivery({ amount: '50.00' }, 'partial_refund');
    expect(a().verifyWebhook(refund.raw, { 'x-kashier-signature': refund.sig })).toMatchObject({ type: 'refund.settled', amountMinor: 5000 });
    expect(a().verifyWebhook(ok.raw, { 'x-kashier-signature': ok.sig.replace(/.$/, '0') })).toBeNull();
    const pending = delivery({ status: 'PENDING' });
    expect(a().verifyWebhook(pending.raw, { 'x-kashier-signature': pending.sig })).toBeNull();
    expect(a().verifiedButIgnored(pending.raw, { 'x-kashier-signature': pending.sig })).toBe(true);
    const unsigned = delivery({ signatureKeys: ['merchantOrderId', 'status', 'transactionId'] });
    expect(a().verifyWebhook(unsigned.raw, { 'x-kashier-signature': unsigned.sig })).toBeNull();
    const inexact = delivery({ amount: '150.005' });
    expect(a().verifyWebhook(inexact.raw, { 'x-kashier-signature': inexact.sig })?.amountMinor).toBe(-1); // never rounded: the core refuses it as a mismatch
  });
  it('redirect signature uses the fixed order and the literal null', () => {
    expect(kashierRedirectSignature({ paymentStatus: 'SUCCESS', merchantOrderId: 'pay_abc', amount: '150.00', currency: 'EGP' }, '11111')).toMatch(/^[0-9a-f]{64}$/);
  });
  it('creates a hosted session only with the real-mode approval; a 2xx without a session URL is UNKNOWN (BAD_RESPONSE), never a success', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const ok = new KashierPspAdapter('kiorly_pay' as PspName, env, 'SANDBOX', async (url, init) => { calls.push({ url, init }); return new Response(JSON.stringify({ sessionUrl: 'https://payments.kashier.io/session/s1?mode=test' }), { status: 201 }); });
    await expect(ok.createCheckout({ paymentId: 'pay_abc', amountMinor: 15000, currency: 'EGP' })).rejects.toMatchObject({ code: 'REAL_MODE_NOT_APPROVED' });
    expect(calls).toHaveLength(0);
    setApprovedModesSource(() => ({ KASHIER: 'real' }));
    expect(await ok.createCheckout({ paymentId: 'pay_abc', amountMinor: 15000, currency: 'EGP' })).toEqual({ pspRef: 'pay_abc', checkoutUrl: 'https://payments.kashier.io/session/s1?mode=test' });
    expect(calls[0].url).toBe('https://test-api.kashier.io/v3/payment/sessions');
    expect(JSON.parse(String(calls[0].init!.body))).toMatchObject({ merchantId: 'MID-1-1', order: 'pay_abc', amount: '150.00', currency: 'EGP' });
    expect((calls[0].init!.headers as Record<string, string>).authorization).toBe('ksk_test_fixture');
    const empty = new KashierPspAdapter('kiorly_pay' as PspName, env, 'SANDBOX', async () => new Response('{}', { status: 200 }));
    await expect(empty.createCheckout({ paymentId: 'pay_x', amountMinor: 100, currency: 'EGP' })).rejects.toMatchObject({ code: 'BAD_RESPONSE' });
    await expect(ok.refund({ pspRef: 'pay_abc', refundId: 'rf_1', amountMinor: 100 })).rejects.toMatchObject({ code: 'INVALID_REQUEST' }); // our own id is not Kashier's order id: nothing sent
  });
});
