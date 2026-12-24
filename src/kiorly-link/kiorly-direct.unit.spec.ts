import { KiorlyClient, KiorlyHttpError, KiorlyTransientError } from './kiorly.client';
import { DIRECT_ERROR_CODES, directErrorKind } from './direct-errors';

jest.mock('../common/outbound-http', () => ({ outboundFetch: jest.fn() }));
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { outboundFetch } = require('../common/outbound-http') as { outboundFetch: jest.Mock };
const reply = (status: number, body: unknown, headers: Record<string, string> = {}) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...headers } });

/** W172: the provider-site consumer of the Clinic `/direct/v1` API. */
describe('KiorlyClient direct channel', () => {
  const saved = { ...process.env };
  beforeEach(() => {
    outboundFetch.mockReset();
    process.env.KIORLY_DIRECT_BASE_URL = 'http://clinic.example/direct/v1/';
    process.env.KIORLY_DIRECT_CLIENT_KEY = 'ic_dsite_test';
    process.env.KIORLY_DIRECT_CLIENT_SECRET = 'direct-secret-test';
    process.env.KIORLY_BASE_URL = 'http://clinic.example/marketplace/v1';
    process.env.KIORLY_CLIENT_KEY = 'marketplace-key';
    process.env.KIORLY_CLIENT_SECRET = 'marketplace-secret';
  });
  afterEach(() => { process.env = { ...saved }; });

  it('calls /direct/v1 with the DIRECT credential (never the Marketplace one) and the caller Idempotency-Key', async () => {
    outboundFetch.mockResolvedValue(reply(200, { id: 'h1' }));
    await new KiorlyClient().directCreateHold('key-1', { clinicId: 'c1', clinicianId: 'd1', typeId: 't1', startsAt: '2027-01-01T09:00:00Z' });
    const [url, init] = outboundFetch.mock.calls[0] as [string, { method: string; headers: Record<string, string> }];
    expect(url).toBe('http://clinic.example/direct/v1/holds');
    expect(init.method).toBe('POST');
    expect(init.headers['idempotency-key']).toBe('key-1');
    expect(JSON.stringify(init.headers)).toContain('ic_dsite_test');
    expect(JSON.stringify(init.headers)).not.toContain('marketplace-key');
    expect(JSON.stringify(init.headers)).not.toContain('marketplace-secret');
  });

  it('maps every direct* method to its route', async () => {
    outboundFetch.mockImplementation(async () => reply(200, {}));
    const c = new KiorlyClient();
    await c.directSlots('c 1', { clinicianId: 'd', typeId: 't', from: 'a', to: 'b' });
    await c.directReleaseHold('c1', 'h/1');
    await c.directConfirmBooking('k', { clinicId: 'c1' });
    await c.directGetBooking('ref 1', 'c1');
    await c.directCancelBooking('ref1', 'why', 'c1');
    await c.directRescheduleBooking('ref1', { startsAt: 'x' }, 'c1');
    const seen = outboundFetch.mock.calls.map((a) => `${(a[1] as { method: string }).method} ${new URL(a[0] as string).pathname}`);
    expect(seen).toEqual([
      'GET /direct/v1/clinics/c%201/slots',
      'DELETE /direct/v1/holds/h%2F1',
      'POST /direct/v1/bookings',
      'GET /direct/v1/bookings/ref%201',
      'POST /direct/v1/bookings/ref1/cancel',
      'POST /direct/v1/bookings/ref1/reschedule',
    ]);
  });

  it('fails closed when the direct credential is not configured (no fallback to the Marketplace credential)', async () => {
    delete process.env.KIORLY_DIRECT_CLIENT_SECRET;
    await expect(new KiorlyClient().directGetBooking('r', 'c1')).rejects.toThrow(/Direct channel is not configured/);
    expect(outboundFetch).not.toHaveBeenCalled();
  });

  it('409 SLOT_TAKEN is a definitive answer that carries the alternatives', async () => {
    outboundFetch.mockResolvedValue(reply(409, { code: 'SLOT_TAKEN', alternatives: [{ startsAt: 'a' }] }));
    const err = await new KiorlyClient().directConfirmBooking('k', { clinicId: 'c1' }).catch((e) => e);
    expect(err).toBeInstanceOf(KiorlyHttpError);
    expect(directErrorKind(err)).toEqual({ kind: 'DEFINITIVE', code: 'SLOT_TAKEN', status: 409, alternatives: [{ startsAt: 'a' }] });
    expect(DIRECT_ERROR_CODES.SLOT_TAKEN.status).toBe(409);
  });

  it('503 CLINIC_PAUSED is retry-later with Retry-After and never opens the circuit', async () => {
    outboundFetch.mockImplementation(async () => reply(503, { code: 'CLINIC_PAUSED', retryAfterSeconds: 60 }, { 'retry-after': '60' }));
    const c = new KiorlyClient();
    let last: unknown;
    for (let i = 0; i < 12; i++) last = await c.directCreateHold('k', { clinicId: 'c1', clinicianId: 'd', typeId: 't', startsAt: 's' }).catch((e) => e);
    expect(last).toBeInstanceOf(KiorlyTransientError);
    expect(directErrorKind(last)).toEqual({ kind: 'RETRY_LATER', code: 'CLINIC_PAUSED', retryAfterSeconds: 60 });
    expect(c.isCircuitOpen('direct:c1')).toBe(false);
  });

  it('other 5xx open the DIRECT circuit of that clinic only, not the Marketplace circuit', async () => {
    outboundFetch.mockImplementation(async () => reply(500, { message: 'boom' }));
    const c = new KiorlyClient();
    for (let i = 0; i < 5; i++) await c.directCreateHold('k', { clinicId: 'c2', clinicianId: 'd', typeId: 't', startsAt: 's' }).catch(() => undefined);
    expect(c.isCircuitOpen('direct:c2')).toBe(true);
    expect(c.isCircuitOpen('c2')).toBe(false);
    const open = await c.directCreateHold('k', { clinicId: 'c2', clinicianId: 'd', typeId: 't', startsAt: 's' }).catch((e) => e);
    expect(directErrorKind(open)).toEqual({ kind: 'RETRY_SAME_KEY', reason: 'CIRCUIT_OPEN' });
    // reads stay possible while the breaker is open
    outboundFetch.mockImplementation(async () => reply(200, { ok: true }));
    await expect(c.directGetBooking('r', 'c2')).resolves.toBeDefined();
  });

  it('a timeout is retry-with-the-same-key; a non-channel error is not classified', async () => {
    const t = Object.assign(new Error('t'), { name: 'TimeoutError' });
    outboundFetch.mockRejectedValue(t);
    const err = await new KiorlyClient().directConfirmBooking('k', { clinicId: 'c3' }).catch((e) => e);
    expect(directErrorKind(err)).toEqual({ kind: 'RETRY_SAME_KEY', reason: 'TIMEOUT' });
    expect(directErrorKind(new TypeError('bug'))).toBeNull();
  });

  it('the Marketplace calls are unchanged: Marketplace base URL, Marketplace credential, breaker keyed by clinic', async () => {
    outboundFetch.mockResolvedValue(reply(200, {}));
    const c = new KiorlyClient();
    await c.createHold({ clinicId: 'c9', clinicianId: 'd', typeId: 't', startsAt: 's', externalRef: 'e' });
    const [url, init] = outboundFetch.mock.calls[0] as [string, { headers: Record<string, string> }];
    expect(url).toBe('http://clinic.example/marketplace/v1/holds');
    expect(JSON.stringify(init.headers)).toContain('marketplace-key');
    outboundFetch.mockImplementation(async () => reply(500, {}));
    for (let i = 0; i < 5; i++) await c.createHold({ clinicId: 'c9', clinicianId: 'd', typeId: 't', startsAt: 's', externalRef: 'e' }).catch(() => undefined);
    expect(c.isCircuitOpen('c9')).toBe(true);
    expect(c.isCircuitOpen('direct:c9')).toBe(false);
  });
});
