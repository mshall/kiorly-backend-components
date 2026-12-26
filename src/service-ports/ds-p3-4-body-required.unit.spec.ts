/** P12-02-4a part-3 review N-3 (W966): `body` is required (every real site sends a rendered body); the owner never sends an empty message. Red first. */
import { assertSendDirectInput, assertSendSecureInput } from '../common/ports/direct-send-port';
const d = (o: Record<string, unknown> = {}) => ({ purpose: 'WA_BOOKING_REPLY', templateId: 't', locale: 'en', market: 'EG', recipient: { kind: 'PHONE_E164', value: '+201000000001' }, variables: {}, issuedAt: new Date().toISOString(), ...o });
const s = (o: Record<string, unknown> = {}) => ({ purpose: 'LEAD_REVEAL_OTP', templateId: 't', locale: 'en', market: 'EG', recipient: { kind: 'PHONE_E164', value: '+201000000001' }, variables: {}, ...o });
describe('body required', () => {
  it('sendDirect and sendSecure refuse a missing body with 400', () => {
    expect(() => assertSendDirectInput(d())).toThrow(expect.objectContaining({ status: 400, code: 'DIRECT_SEND_BAD_INPUT' }));
    expect(() => assertSendSecureInput(s())).toThrow(expect.objectContaining({ status: 400 }));
  });
  it('accepts a rendered body', () => {
    expect(() => assertSendDirectInput(d({ body: 'hello' }))).not.toThrow();
    expect(() => assertSendSecureInput(s({ body: 'code' }))).not.toThrow();
  });
});
