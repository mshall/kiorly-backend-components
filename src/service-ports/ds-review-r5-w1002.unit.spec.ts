/** P12-02-4a review round 5 (W1002 at 85f976dc, DeepSeek D-1/D-2, Kimi R-P3-1/R-P3-5): B1 the REAL default failover config must not drop a caller-named channel; B2 a malformed first delivery must not poison the idempotency key; M3 mixed suppressed and failed. Synthetic data only. Red first. */
import { randomBytes } from 'node:crypto';
import { PortRegistry } from './port-registry';
import { PortServerController } from './port-server';
import { MemoryPortStateStore } from './port-state-store';
import { signPortRequest } from './port-signing';
import { PORT_PATH_PREFIX } from './service-ports-public';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';
import { MESSAGING_CHANNELS_DEFAULT } from '../messaging/messaging-config';
import { DIRECT_SEND_ERROR, receiveInboundHashBody } from '../common/ports/direct-send-port';

const PHONE = '+201000000001';
const ON = { SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE: 'true', SEPARATION_PORT_NOTIFY_SENDSECURE_SERVE: 'true', SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_SERVE: 'true' };
function hubWith(results: Array<Record<string, unknown>> = [{ ok: true, id: 'log_1', retryable: false }]) {
  const q = [...results];
  return { config: async () => MESSAGING_CHANNELS_DEFAULT(), send: jest.fn(async (_m: any) => (q.length > 1 ? q.shift()! : q[0]!)), receive: jest.fn(async (_m: any) => ({ id: 'log_in_1', duplicate: false })) };
}
const setup = (hub = hubWith()) => {
  const registry = new PortRegistry();
  new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), ON).onModuleInit();
  return { registry, hub, call: (op: string, i: unknown) => registry.get('notify' as never, op)(i as never, { port: 'notify', op, remote: true, caller: 'marketplace', receivedAtMs: Date.now(), deadlineAtMs: Date.now() + 6000 } as never) };
};
const direct = (o: Record<string, unknown> = {}) => ({ purpose: 'AI_COST_ALERT', templateId: 'cost_alert', locale: 'en', market: 'EG', recipient: { kind: 'EMAIL', value: 'ops@example.test' }, variables: {}, body: 'cap reached', issuedAt: new Date().toISOString(), ...o });

describe('B1: the repo default failover config (SECURITY = SMS, WHATSAPP; REMINDER = WHATSAPP, SMS) never swallows a caller-named channel', () => {
  it('AI_COST_ALERT (class SECURITY) to an e-mail recipient is SENT on EMAIL, not a stored FAILED with nothing sent', async () => {
    const s = setup();
    const a = await s.call('sendDirect', direct());
    expect(s.hub.send).toHaveBeenCalledTimes(1);
    expect(s.hub.send.mock.calls[0]![0]).toMatchObject({ channel: 'EMAIL', messageClass: 'SECURITY' });
    expect(a).toMatchObject({ outcome: 'SENT', channel: 'EMAIL' });
  });
  it('AVAILABILITY_NOTICE as REMINDER to an e-mail recipient is SENT on EMAIL', async () => {
    const s = setup();
    const a = await s.call('sendDirect', direct({ purpose: 'AVAILABILITY_NOTICE', messageClass: 'REMINDER' }));
    expect(s.hub.send).toHaveBeenCalledTimes(1);
    expect(a).toMatchObject({ outcome: 'SENT', channel: 'EMAIL' });
  });
  it('PUSH-only and SMS-only recipients on each class are sent (SMS is in SECURITY and REMINDER; PUSH is always tried)', async () => {
    for (const [purpose, extra] of [['AI_COST_ALERT', {}], ['AVAILABILITY_NOTICE', { messageClass: 'REMINDER' }], ['AI_ASSISTANT_REPLY', {}]] as const) {
      const s = setup();
      expect(await s.call('sendDirect', direct({ purpose, ...extra, recipient: undefined, targets: [{ channel: 'SMS', kind: 'PHONE_E164', value: PHONE }] }))).toMatchObject({ outcome: 'SENT', channel: 'SMS' });
      const p = setup();
      expect(await p.call('sendDirect', direct({ purpose, ...extra, recipient: undefined, targets: [{ channel: 'PUSH', kind: 'DEVICE_TOKEN', value: 'tok_synthetic_1234567890' }] }))).toMatchObject({ outcome: 'SENT', channel: 'PUSH' });
    }
  });
  it('several targets: the class order still decides the order (SECURITY tries SMS before the caller-named EMAIL, which is the last resort)', async () => {
    const hub = hubWith([{ ok: false, error: 'X', retryable: false }, { ok: true, id: 'log_2' }]);
    const s = setup(hub);
    const a = await s.call('sendDirect', direct({ recipient: undefined, targets: [{ channel: 'EMAIL', kind: 'EMAIL', value: 'ops@example.test' }, { channel: 'SMS', kind: 'PHONE_E164', value: PHONE }] }));
    expect(hub.send.mock.calls.map((c: any) => c[0].channel)).toEqual(['SMS', 'EMAIL']);
    expect(a).toMatchObject({ outcome: 'SENT', channel: 'EMAIL' });
  });
  it('a per-purpose FIXED order stays closed: a one-time code to an e-mail only recipient is a 422 DIRECT_SEND_NO_ELIGIBLE_CHANNEL, nothing sent (400 BAD_INPUT is for schema-invalid input only)', async () => {
    const s = setup();
    await expect(s.call('sendSecure', { purpose: 'LEAD_REVEAL_OTP', templateId: 'reveal_otp', locale: 'en', market: 'EG', recipient: { kind: 'EMAIL', value: 'a@example.test' }, variables: { code: '482913' }, body: 'Your code 482913' })).rejects.toMatchObject({ status: 422, code: DIRECT_SEND_ERROR.NO_ELIGIBLE_CHANNEL });
    expect(s.hub.send).not.toHaveBeenCalled();
  });
  it('the impossible-send precheck runs BEFORE the budget: 25 refused requests (limit 20 per hour) are all 422, never a 429, so a refused request spends nothing', async () => {
    const s = setup();
    const req = { purpose: 'LEAD_REVEAL_OTP', templateId: 'reveal_otp', locale: 'en', market: 'EG', recipient: { kind: 'EMAIL', value: 'a@example.test' }, variables: { code: '482913' }, body: 'Your code 482913' };
    for (let n = 0; n < 25; n++) await expect(s.call('sendSecure', req)).rejects.toMatchObject({ status: 422, code: DIRECT_SEND_ERROR.NO_ELIGIBLE_CHANNEL });
    expect(s.hub.send).not.toHaveBeenCalled();
  });
  it('a failing PUSH target is attempted ONCE (PUSH is first and is never also an extra), then the class order, then the named extra', async () => {
    const hub = hubWith([{ ok: false, error: 'X', retryable: false }]); // every channel fails, so the whole order is walked
    const s = setup(hub);
    const a = await s.call('sendDirect', direct({ recipient: undefined, targets: [{ channel: 'EMAIL', kind: 'EMAIL', value: 'ops@example.test' }, { channel: 'PUSH', kind: 'DEVICE_TOKEN', value: 'tok_synthetic_1234567890' }, { channel: 'SMS', kind: 'PHONE_E164', value: PHONE }] }));
    expect(hub.send.mock.calls.map((c: any) => c[0].channel)).toEqual(['PUSH', 'SMS', 'EMAIL']);
    expect(a).toMatchObject({ outcome: 'FAILED', channel: 'EMAIL' });
  });
});

describe('M3: mixed suppressed and failed is FAILED, not SUPPRESSED', () => {
  it('one ADDRESS_SUPPRESSED and one terminal failure answers FAILED (suppression needs every attempt suppressed)', async () => {
    const hub = hubWith([{ ok: false, error: 'ADDRESS_SUPPRESSED', retryable: false }, { ok: false, error: 'PROVIDER_REJECTED', retryable: false }]);
    const s = setup(hub);
    const a = await s.call('sendDirect', direct({ purpose: 'AI_ASSISTANT_REPLY', recipient: undefined, targets: [{ channel: 'WHATSAPP', kind: 'PHONE_E164', value: PHONE }, { channel: 'SMS', kind: 'PHONE_E164', value: PHONE }] }));
    expect(hub.send).toHaveBeenCalledTimes(2);
    expect(a).toMatchObject({ outcome: 'FAILED' });
  });
  it('every attempt suppressed answers SUPPRESSED (control)', async () => {
    const hub = hubWith([{ ok: false, error: 'ADDRESS_SUPPRESSED', retryable: false }]);
    const s = setup(hub);
    const a = await s.call('sendDirect', direct({ purpose: 'AI_ASSISTANT_REPLY', recipient: undefined, targets: [{ channel: 'WHATSAPP', kind: 'PHONE_E164', value: PHONE }, { channel: 'SMS', kind: 'PHONE_E164', value: PHONE }] }));
    expect(a).toMatchObject({ outcome: 'SUPPRESSED' });
  });
});

describe('B2: receiveInbound input is validated BEFORE the idempotency key is claimed', () => {
  const SECRET = randomBytes(24).toString('hex');
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_NOTIFY_SERVE']) saved[k] = process.env[k]; process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_NOTIFY_SERVE = 'true'; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  const post = async (ctl: PortServerController, body: Record<string, unknown>, key: string) => {
    const raw = JSON.stringify(body); const path = `${PORT_PATH_PREFIX}/notify/receiveInbound`;
    const s = signPortRequest({ caller: 'marketplace', secret: SECRET, method: 'POST', path, body: raw });
    let status = 0; let out: any; const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
    await ctl.handle('notify', 'receiveInbound', { rawBody: Buffer.from(raw), headers: { ...Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), 'idempotency-key': key }, body } as never, res);
    return { status, out };
  };
  const rig = () => { const s = setup(); return { ...s, ctl: new PortServerController(s.registry, new MemoryPortStateStore()) }; };
  const clean = { channel: 'WHATSAPP', from: PHONE, text: 'hello', providerRef: 'wamid.SYNR5' };
  const malformed = { ...clean, text: 'x'.repeat(5000) };
  it('malformed first (text over the limit), then a clean retry with the same key: 400 then 200, hub.receive once', async () => {
    const r = rig();
    expect((await post(r.ctl, malformed, 'wa-in:wamid.SYNR5')).status).toBe(400);
    expect(r.hub.receive).not.toHaveBeenCalled();
    const ok = await post(r.ctl, clean, 'wa-in:wamid.SYNR5');
    expect(ok.status).toBe(200); expect(ok.out).toMatchObject({ result: { logId: 'log_in_1' } });
    expect(r.hub.receive).toHaveBeenCalledTimes(1);
  });
  it('clean first, then a malformed replay of the same key: the malformed one is 400 and never reaches the hub; the clean answer is not overwritten', async () => {
    const r = rig();
    expect((await post(r.ctl, clean, 'wa-in:wamid.SYNR5')).status).toBe(200);
    expect((await post(r.ctl, malformed, 'wa-in:wamid.SYNR5')).status).toBe(400);
    const again = await post(r.ctl, clean, 'wa-in:wamid.SYNR5');
    expect(again.status).toBe(200);
    expect(r.hub.receive).toHaveBeenCalledTimes(1);
  });
  it('the hash hook itself refuses a malformed body with a typed 400', () => {
    expect(() => receiveInboundHashBody(malformed, { secret: SECRET, idempotencyKey: 'wa-in:wamid.SYNR5' })).toThrow();
  });
});
