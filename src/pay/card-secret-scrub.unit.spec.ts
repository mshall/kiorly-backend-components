import { CARD_SECRET_MASK, scrubCardSecrets, scrubRawBody } from './card-secret-scrub';

// Card secrets are built at run time: no test card number is written whole in this file.
const PAN = ['4111', '1111', '1111', '1111'].join('');
const NOT_LUHN = ['4111', '1111', '1111', '1112'].join('');

describe('card secret scrub (G01 S14 R043)', () => {
  it('removes the number, the security code and track data by key, keeps the allowed card facts', () => {
    const out = scrubCardSecrets({ eventId: 'e1', amountMinor: 100, card: { brand: 'visa', last4: '1111', fingerprint: 'fp_1', threeDs: 'PASSED', number: PAN, pan: PAN, cvv: '123', cvc: '123', track2: 'x', expMonth: 12 }, source: { cardNumber: PAN, securityCode: '123' } });
    expect(out).toEqual({ eventId: 'e1', amountMinor: 100, card: { brand: 'visa', last4: '1111', fingerprint: 'fp_1', threeDs: 'PASSED', number: CARD_SECRET_MASK, pan: CARD_SECRET_MASK, cvv: CARD_SECRET_MASK, cvc: CARD_SECRET_MASK, track2: CARD_SECRET_MASK, expMonth: 12 }, source: { cardNumber: CARD_SECRET_MASK, securityCode: CARD_SECRET_MASK } });
  });
  it('removes a Luhn-valid 13-19 digit number wherever it sits (any key, spaced or dashed), and leaves other digit strings alone', () => {
    const out = scrubCardSecrets({ memo: `paid with ${PAN.slice(0, 4)} ${PAN.slice(4, 8)} ${PAN.slice(8, 12)} ${PAN.slice(12)}`, nested: [{ note: PAN }], dashed: PAN.replace(/(\d{4})(?=\d)/g, '$1-'), order: '20261226123456', notLuhn: NOT_LUHN });
    expect(JSON.stringify(out)).not.toContain(PAN);
    expect(JSON.stringify(out)).not.toContain(`${PAN.slice(0, 4)} ${PAN.slice(4, 8)}`);
    expect(out).toMatchObject({ order: '20261226123456', notLuhn: NOT_LUHN });
  });
  it('does not mutate its input and keeps dates, null and numbers', () => {
    const input = { at: new Date(0), n: null, k: 5, card: { number: PAN } };
    const out = scrubCardSecrets(input);
    expect(input.card.number).toBe(PAN);
    expect(out.at).toBeInstanceOf(Date); expect(out.n).toBeNull(); expect(out.k).toBe(5);
  });
  it('scrubRawBody keeps JSON valid and scrubs non-JSON text', () => {
    expect(JSON.parse(scrubRawBody(JSON.stringify({ card: { number: PAN }, ok: 1 })))).toEqual({ card: { number: CARD_SECRET_MASK }, ok: 1 });
    expect(scrubRawBody(`not json ${PAN}`)).not.toContain(PAN);
  });
});
