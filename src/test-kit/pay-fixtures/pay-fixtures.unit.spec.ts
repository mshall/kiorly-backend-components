import { readdirSync } from 'node:fs';
import { CARDGW_ENV, FIXTURE_DIR, FAWRY_ENV, PAYMOB_ENV, cardgwEvent, cardgwSigned, fakeVendor, fawryCallback, fixture, fixtureText, paymobCallback, paymobTxn } from './index';

const FILES = [
  'cardgw-checkout-response.json', 'cardgw-webhook-captured.json', 'cardgw-webhook-dispute-opened.json',
  'fawry-callback-paid.json', 'fawry-refund-response.json', 'fawry-status-paid.json',
  'paymob-intention-response.json', 'paymob-transaction-success.json',
  'settlement-fawry.csv', 'settlement-generic.json', 'settlement-paymob.csv',
];

describe('shared pay fixtures (test-kit)', () => {
  it('ships every vendor payload next to the module, JSON parseable and CSV readable', () => {
    expect(readdirSync(FIXTURE_DIR).sort()).toEqual([...FILES].sort());
    for (const f of FILES.filter((n) => n.endsWith('.json'))) expect(() => JSON.parse(fixtureText(f))).not.toThrow();
    expect(fixtureText('settlement-fawry.csv').split('\n')[0]).toBe('Merchant Ref Number,Fawry Ref,Transaction Type,Amount,Fawry Fees,Payment Date,Settlement Reference');
    expect(fixtureText('settlement-paymob.csv').split('\n')[0]).toContain('Transaction ID,Order ID');
  });

  it('substitutes __PLACEHOLDER__ values and builds parseable dummy-vendor payloads', () => {
    expect(paymobTxn('pay_unit_1').order.merchant_order_id).toBe('pay_unit_1');
    expect(paymobTxn('pay_unit_2', { amount_cents: 500, order: { id: 7 } }).order).toMatchObject({ id: 7, merchant_order_id: 'pay_unit_2' });
    expect(cardgwEvent('cardgw-webhook-captured.json', 'pay_unit_3', 'chk_x')).toMatchObject({ reference: 'pay_unit_3', paymentRef: 'chk_x' });
    expect(JSON.parse(fawryCallback('pay_unit_4'))).toMatchObject({ merchantRefNumber: 'pay_unit_4' });
    expect(JSON.parse(fawryCallback('pay_unit_4')).messageSignature).toEqual(expect.any(String));

    const cb = paymobCallback({ id: 1 });
    expect(cb.raw).toContain('"type":"TRANSACTION"');
    expect(cb.query.hmac).toHaveLength(128);
    expect(PAYMOB_ENV.PAYMOB_HMAC_SECRET).toBe('paymob_hmac_dummy_secret_0001');
    expect(FAWRY_ENV.FAWRY_SECURE_KEY).toBe('fawry_secure_dummy_0001');

    const signed = cardgwSigned({ id: 'evt_unit' });
    expect(signed.headers).toBeDefined();
    expect(Object.keys(signed.headers).some((k) => k.toLowerCase().includes('signature'))).toBe(true);
    expect(CARDGW_ENV.CARDGW_WEBHOOK_SECRET).toBe('cardgw_whsec_dummy_0123456789');
  });

  it('fakeVendor scripts replies by method and path and captures calls', async () => {
    const v = fakeVendor([{ match: '/checkouts', method: 'POST', reply: [{ status: 201, json: { id: 'chk_1' } }, { status: 200, json: { id: 'chk_2' } }] }]);
    const first = await v.fn('https://api.cardgw.example/v1/checkouts', { method: 'POST', body: JSON.stringify({ a: 1 }) });
    expect(first.status).toBe(201);
    expect(await first.json()).toEqual({ id: 'chk_1' });
    expect(v.count('POST', '/checkouts')).toBe(1);
    expect(v.calls[0].body).toEqual({ a: 1 });
    expect((await v.fn('https://api.cardgw.example/v1/other')).status).toBe(599);
  });
});
