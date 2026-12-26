/** P12-02-4a (W955) part 3: owner handlers of notify.sendDirect / sendSecure / receiveInbound. Fake hub, in-memory limiter, synthetic data only. Red first. */
import { PortRegistry } from './port-registry';
import { PortError, PortNotWiredError } from './port-contract';
import { isOpServed } from '../common/ports/port-config';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';
import { DIRECT_SEND_ERROR } from '../common/ports/direct-send-port';

const PHONE = '+201000000001';
const ON = { SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE: 'true', SEPARATION_PORT_NOTIFY_SENDSECURE_SERVE: 'true', SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_SERVE: 'true' };
const cfgOrder = { failoverOrder: { TRANSACTIONAL: ['WHATSAPP', 'SMS', 'EMAIL'], SECURITY: ['WHATSAPP', 'SMS', 'EMAIL'], REMINDER: ['WHATSAPP'], MARKETING: ['EMAIL'] } };
function fakeHub(results: Array<Record<string, unknown>> = [{ ok: true, id: 'log_1', retryable: false }]) {
  const q = [...results];
  return { sent: [] as any[], config: async () => cfgOrder, send: jest.fn(async function (this: any, m: any) { (this as any); sentLog.push(m); return q.length > 1 ? q.shift()! : q[0]!; }), receive: jest.fn(async (_m: any) => ({ id: 'log_in_1', duplicate: false })) };
}
const sentLog: any[] = [];
beforeEach(() => { sentLog.length = 0; });
const setup = (env: Record<string, string> = ON, hub = fakeHub()) => {
  const registry = new PortRegistry();
  const limiter = new SlidingWindowLimiter();
  new NotifyDirectHandlers(registry, hub as never, undefined, limiter, env).onModuleInit();
  return { registry, hub, limiter, call: (op: string, i: unknown, ctx: Record<string, unknown> = {}) => registry.get('notify' as never, op)(i as never, { port: 'notify', op, remote: true, caller: 'marketplace', receivedAtMs: Date.now(), deadlineAtMs: Date.now() + 6000, ...ctx } as never) };
};
const direct = (o: Record<string, unknown> = {}) => ({ purpose: 'WA_BOOKING_REPLY', templateId: 'booking_reply', locale: 'en', market: 'EG', recipient: { kind: 'PHONE_E164', value: PHONE }, variables: {}, body: 'Hello', issuedAt: new Date().toISOString(), ...o });
const secure = (o: Record<string, unknown> = {}) => ({ purpose: 'LEAD_REVEAL_OTP', templateId: 'reveal_otp', locale: 'en', market: 'EG', recipient: { kind: 'PHONE_E164', value: PHONE }, variables: { code: '482913' }, body: 'Your code 482913', ...o });

describe('per-op serve flags (default OFF = 501)', () => {
  it('isOpServed is false when unset and strict on a bad value', () => {
    expect(isOpServed('notify', 'sendDirect', {})).toBe(false);
    expect(isOpServed('notify', 'sendDirect', { SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE: 'true' })).toBe(true);
    expect(() => isOpServed('notify', 'sendDirect', { SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE: 'yes' })).toThrow();
  });
  it('with no flag no handler is registered: every new op answers PortNotWiredError (501)', () => {
    const s = setup({});
    for (const op of ['sendDirect', 'sendSecure', 'receiveInbound']) expect(() => s.registry.get('notify' as never, op)).toThrow(PortNotWiredError);
  });
  it('each op is registered by its own flag only', () => {
    const s = setup({ SEPARATION_PORT_NOTIFY_SENDSECURE_SERVE: 'true' });
    expect(() => s.registry.get('notify' as never, 'sendSecure')).not.toThrow();
    expect(() => s.registry.get('notify' as never, 'sendDirect')).toThrow(PortNotWiredError);
  });
});

describe('start-up', () => {
  it('flags OFF: boots with no hub, no database and no limiter (an owner graph without messaging is untouched)', () => {
    expect(() => new NotifyDirectHandlers(new PortRegistry(), undefined, undefined, undefined, {}).onModuleInit()).not.toThrow();
  });
  it('a served budgeted op without a database limiter refuses to start (never a silent in-memory limiter)', () => {
    expect(() => new NotifyDirectHandlers(new PortRegistry(), undefined, undefined, undefined, { SEPARATION_PORT_NOTIFY_SENDSECURE_SERVE: 'true' }).onModuleInit()).toThrow(/limiter/);
  });
  it('no hub reachable at call time: 503, no detail', async () => {
    const registry = new PortRegistry();
    new NotifyDirectHandlers(registry, undefined, undefined, new SlidingWindowLimiter(), { SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_SERVE: 'true' }).onModuleInit();
    await expect(registry.get('notify' as never, 'receiveInbound')({ channel: 'WHATSAPP', from: PHONE, text: 'hi' } as never, { port: 'notify', op: 'receiveInbound', remote: true } as never)).rejects.toMatchObject({ status: 503, code: DIRECT_SEND_ERROR.UNAVAILABLE });
  });
});

describe('sendDirect handler', () => {
  it('sends through the hub and answers allow-listed fields only', async () => {
    const s = setup();
    const a: any = await s.call('sendDirect', direct());
    expect(a).toEqual({ outcome: 'SENT', channel: 'WHATSAPP', messageLogId: 'log_1', retryable: false, invalidToken: false });
    expect(JSON.stringify(a)).not.toContain(PHONE);
  });
  it('maps a bad input to the typed 4xx PortError', async () => {
    const s = setup();
    await expect(s.call('sendDirect', direct({ purpose: 'NOPE' }))).rejects.toMatchObject({ status: 400, code: DIRECT_SEND_ERROR.BAD_INPUT });
    await expect(s.call('sendDirect', direct({ issuedAt: new Date(Date.now() - 3_600_000).toISOString() }))).rejects.toMatchObject({ status: 400, code: DIRECT_SEND_ERROR.STALE });
  });
  it('uses the fixed class of the purpose, never a request value (AI_COST_ALERT stays SECURITY as observed)', async () => {
    const s = setup();
    await s.call('sendDirect', direct({ purpose: 'AI_COST_ALERT' }));
    expect(sentLog[0].messageClass).toBe('SECURITY');
  });
  it('passes the caller-chosen class only where the purpose allows it', async () => {
    const s = setup();
    await s.call('sendDirect', direct({ purpose: 'AVAILABILITY_NOTICE', messageClass: 'REMINDER' }));
    expect(sentLog[0].messageClass).toBe('REMINDER');
  });
  it('reports a dead push token as invalidToken so the CALLER revokes its own row', async () => {
    const s = setup(ON, fakeHub([{ ok: false, id: 'log_2', retryable: false, invalidToken: true, error: 'INVALID_TOKEN' }]));
    const a: any = await s.call('sendDirect', direct({ purpose: 'PUSH_PASSPORT_LINK', recipient: { kind: 'DEVICE_TOKEN', value: 'tok_synthetic_abcdefghij' }, data: { i: 'li_' + 'a'.repeat(22), v: 1, collapseId: 'kx:' + '0'.repeat(16) } }));
    expect(a).toMatchObject({ outcome: 'FAILED', invalidToken: true, retryable: false });
  });
  it('a retryable provider failure is an answer with retryable:true (the durable outbox decides, -4b)', async () => {
    const s = setup(ON, fakeHub([{ ok: false, id: 'log_3', retryable: true, error: 'THROTTLED' }]));
    expect(await s.call('sendDirect', direct({ targets: undefined, recipient: { kind: 'PHONE_E164', value: PHONE } }))).toMatchObject({ outcome: 'FAILED', retryable: true });
  });
  it('a suppressed address answers SUPPRESSED, not FAILED', async () => {
    const s = setup(ON, fakeHub([{ ok: false, id: 'log_4', retryable: false, error: 'ADDRESS_SUPPRESSED' }]));
    expect(await s.call('sendDirect', direct({ purpose: 'LEAD_ACK_AND_TEAM_NOTICE', recipient: { kind: 'EMAIL', value: 'a@example.test' } }))).toMatchObject({ outcome: 'SUPPRESSED' });
  });
  it('enforces the budget: the 21st send in an hour to one recipient and purpose is a 429', async () => {
    const s = setup();
    for (let n = 0; n < 20; n++) await s.call('sendDirect', direct());
    await expect(s.call('sendDirect', direct())).rejects.toMatchObject({ status: 429, code: DIRECT_SEND_ERROR.RATE_LIMITED, cacheable: false });
  });
});

describe('sendSecure handler', () => {
  it('the mock log keeps a masked body, the adapter gets the real one', async () => {
    const s = setup();
    const a: any = await s.call('sendSecure', secure());
    expect(a).toEqual({ outcome: 'SENT', channel: 'WHATSAPP', messageLogId: 'log_1' });
    expect(sentLog[0].body).toContain('482913');
    expect(sentLog[0].logBody).not.toContain('482913');
    expect(JSON.stringify(a)).not.toContain('482913');
  });
  it('stops walking channels after the owner-clock deadline and answers a retryable 502, never a second send', async () => {
    const s = setup(ON, fakeHub([{ ok: false, id: 'log_5', retryable: true, error: 'THROTTLED' }]));
    const t = Date.now();
    await expect(s.call('sendSecure', secure({ recipient: undefined, targets: [{ channel: 'WHATSAPP', kind: 'PHONE_E164', value: PHONE }, { channel: 'SMS', kind: 'PHONE_E164', value: PHONE }] }), { deadlineAtMs: t - 1 })).rejects.toMatchObject({ status: 502, code: DIRECT_SEND_ERROR.RETRYABLE_FAILURE });
    expect(s.hub.send).not.toHaveBeenCalled();
  });
  it('a non-retryable failure is an answer (FAILED), not an error', async () => {
    const s = setup(ON, fakeHub([{ ok: false, id: 'log_6', retryable: false, error: 'BAD_RECIPIENT' }]));
    expect(await s.call('sendSecure', secure())).toMatchObject({ outcome: 'FAILED' });
  });
  it('a refused first-seen hit is not a 429 and the at-cap retry is refused again', async () => {
    const s = setup();
    for (let n = 0; n < 3; n++) await s.call('sendSecure', secure());
    await expect(s.call('sendSecure', secure())).rejects.toMatchObject({ status: 429 });
    await expect(s.call('sendSecure', secure())).rejects.toMatchObject({ status: 429 });
  });
  it('no code, recipient or body in an error', async () => {
    const s = setup();
    for (let n = 0; n < 3; n++) await s.call('sendSecure', secure());
    const e: any = await (s.call('sendSecure', secure()) as Promise<unknown>).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PortError);
    expect(JSON.stringify([e.message, e.extra, e.code])).not.toMatch(/482913|\+2010/);
  });
});

describe('receiveInbound handler', () => {
  it('records through hub.receive and answers {logId,duplicate,stopHandled}', async () => {
    const s = setup();
    const a = await s.call('receiveInbound', { channel: 'WHATSAPP', from: PHONE, text: 'STOP', providerRef: 'wamid.SYN1' });
    expect(a).toEqual({ logId: 'log_in_1', duplicate: false, stopHandled: true });
    expect(s.hub.receive.mock.calls[0]![0]).toMatchObject({ channel: 'WHATSAPP', from: PHONE, text: 'STOP', providerRef: 'wamid.SYN1' });
    expect(s.hub.receive.mock.calls[0]![0]).not.toHaveProperty('occurredAtMs');
  });
  it('a caller-supplied time is refused (the owner stamps it)', async () => {
    const s = setup();
    await expect(s.call('receiveInbound', { channel: 'WHATSAPP', from: PHONE, text: 'hi', occurredAtMs: 1 })).rejects.toMatchObject({ status: 400 });
  });
  it('a duplicate provider message is answered duplicate:true', async () => {
    const hub = fakeHub(); hub.receive.mockResolvedValueOnce({ id: 'log_in_9', duplicate: true });
    const s = setup(ON, hub);
    expect(await s.call('receiveInbound', { channel: 'WHATSAPP', from: PHONE, text: 'hello', providerRef: 'wamid.SYN2' })).toMatchObject({ logId: 'log_in_9', duplicate: true, stopHandled: false });
  });
});
