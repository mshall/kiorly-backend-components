/** P12-02 BC-1 and BC-2 (W984, from W976's plan F-1, F-3, F-7). Real default failover order, fake hub, in-memory limiter, synthetic data only. Red first. */
import { PortRegistry } from './port-registry';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';
import { MESSAGING_CHANNELS_DEFAULT } from '../messaging/messaging-public';
import { DIRECT_SEND_ERROR, sendDirectHashBody } from '../common/ports/direct-send-port';
import { PORT_DEFS } from './port-definitions';
import * as pub from './service-ports-public';

const ON = { SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE: 'true', SEPARATION_PORT_NOTIFY_SENDSECURE_SERVE: 'true' };
const sent: any[] = [];
beforeEach(() => { sent.length = 0; });
const setup = () => {
  const hub = { config: async () => MESSAGING_CHANNELS_DEFAULT(), send: jest.fn(async (m: any) => { sent.push(m); return { ok: true, id: 'log_1', retryable: false }; }) };
  const registry = new PortRegistry();
  new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), ON).onModuleInit();
  return (op: string, i: unknown) => registry.get('notify' as never, op)(i as never, { port: 'notify', op, remote: true, caller: 'marketplace', receivedAtMs: Date.now(), deadlineAtMs: Date.now() + 6000 } as never);
};
const base = (o: Record<string, unknown> = {}) => ({ purpose: 'AI_COST_ALERT', templateId: 'cost_cap', locale: 'en', market: 'EG', body: 'Cap reached', issuedAt: new Date().toISOString(), ...o });
const email = { kind: 'EMAIL', value: 'ops@example.test' };

describe('BC-1 (F-1): an explicit single target is always attempted, under the REAL default failover order', () => {
  it('the default SECURITY order has no EMAIL (the premise of the bug)', () => {
    expect(MESSAGING_CHANNELS_DEFAULT().failoverOrder!.SECURITY).not.toContain('EMAIL');
  });
  it('AI_COST_ALERT to one EMAIL target sends once on EMAIL', async () => {
    const call = setup();
    const a: any = await call('sendDirect', base({ targets: [{ channel: 'EMAIL', ...email }] }));
    expect(a).toMatchObject({ outcome: 'SENT', channel: 'EMAIL' });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ channel: 'EMAIL', messageClass: 'SECURITY' });
  });
  it('generic: a single SMS target for a class whose order omits SMS (TRANSACTIONAL order of a market without SMS) is still sent', async () => {
    const hub = { config: async () => ({ failoverOrder: { TRANSACTIONAL: ['WHATSAPP'], SECURITY: [], REMINDER: [], MARKETING: [] } }), send: jest.fn(async (m: any) => { sent.push(m); return { ok: true, id: 'log_2', retryable: false }; }) };
    const registry = new PortRegistry();
    new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), ON).onModuleInit();
    const a: any = await registry.get('notify' as never, 'sendDirect')(base({ purpose: 'AVAILABILITY_NOTICE', targets: [{ channel: 'SMS', kind: 'PHONE_E164', value: '+201000000001' }] }) as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'marketplace' } as never);
    expect(a).toMatchObject({ outcome: 'SENT', channel: 'SMS' });
  });
  it('several targets: the class order is a PRIORITY (-4a canonical B1): SECURITY with [EMAIL, SMS] sends SMS first and stops on success', async () => {
    const call = setup();
    await call('sendDirect', base({ targets: [{ channel: 'EMAIL', ...email }, { channel: 'SMS', kind: 'PHONE_E164', value: '+201000000001' }] }));
    expect(sent.map((m) => m.channel)).toEqual(['SMS']);
  });
  it('several targets: a named channel outside the class order is NEVER dropped, it is tried after the listed ones when they fail', async () => {
    const hub = { config: async () => MESSAGING_CHANNELS_DEFAULT(), send: jest.fn(async (m: any) => { sent.push(m); return m.channel === 'SMS' ? { ok: false, id: 'f', error: 'PROVIDER_DOWN', retryable: false } : { ok: true, id: 'ok' }; }) };
    const registry = new PortRegistry();
    new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), ON).onModuleInit();
    const a: any = await registry.get('notify' as never, 'sendDirect')(base({ targets: [{ channel: 'EMAIL', ...email }, { channel: 'SMS', kind: 'PHONE_E164', value: '+201000000001' }] }) as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'marketplace' } as never);
    expect(sent.map((m) => m.channel)).toEqual(['SMS', 'EMAIL']);
    expect(a).toMatchObject({ outcome: 'SENT', channel: 'EMAIL' });
  });
  it('PUSH among several targets is always tried (not part of the person-channel order)', async () => {
    const call = setup();
    await call('sendDirect', base({ targets: [{ channel: 'EMAIL', ...email }, { channel: 'PUSH', kind: 'DEVICE_TOKEN', value: 'tok_synthetic_abcdefghij' }] }));
    expect(sent.map((m) => m.channel)).toEqual(['PUSH']);
  });
  it('an EMPTY class order never drops named targets (-4a canonical B1): both are candidates, the first named is sent and sent once', async () => {
    const hub = { config: async () => ({ failoverOrder: { TRANSACTIONAL: [], SECURITY: [], REMINDER: [], MARKETING: [] } }), send: jest.fn(async (m: any) => { sent.push(m); return { ok: true, id: 'x' }; }) };
    const registry = new PortRegistry();
    new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), ON).onModuleInit();
    await registry.get('notify' as never, 'sendDirect')(base({ targets: [{ channel: 'EMAIL', ...email }, { channel: 'SMS', kind: 'PHONE_E164', value: '+201000000001' }] }) as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'marketplace' } as never);
    expect(sent.map((m) => m.channel)).toEqual(['EMAIL']);
  });
  it('a purpose-level order (sendSecure LEAD_REVEAL_OTP: WhatsApp, SMS only) is policy and is NOT widened by a single target', async () => {
    const call = setup();
    await expect(call('sendSecure', { purpose: 'LEAD_REVEAL_OTP', templateId: 'reveal_otp', locale: 'en', market: 'EG', targets: [{ channel: 'EMAIL', ...email }], variables: { code: '482913' }, body: 'Your code 482913' }))
      .rejects.toMatchObject({ status: 422, code: DIRECT_SEND_ERROR.NO_ELIGIBLE_CHANNEL });
    expect(sent).toHaveLength(0);
  });
});

describe('BC-1 (F-7): the public barrel exports the contract and isOpRemote', () => {
  it.each(['isOpRemote', 'isOpServed', 'assertSendDirectInput', 'DIRECT_SEND_PURPOSE_CLASS', 'DIRECT_SEND_ERROR', 'DIRECT_SEND_LIMITS', 'sendDirectHashBody'])('%s', (n) => { expect(typeof (pub as any)[n]).not.toBe('undefined'); });
});

describe('BC-1 delta (Kimi B-1): a sole PUSH target is attempted exactly ONCE, whatever the first answer', () => {
  const push = { channel: 'PUSH', kind: 'DEVICE_TOKEN', value: 'tok_synthetic_abcdefghij' };
  const run = async (first: Record<string, unknown>) => {
    const hub = { config: async () => MESSAGING_CHANNELS_DEFAULT(), send: jest.fn(async () => first) };
    const registry = new PortRegistry();
    new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), ON).onModuleInit();
    const call = () => registry.get('notify' as never, 'sendDirect')(base({ purpose: 'AVAILABILITY_NOTICE', targets: [push] }) as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'marketplace' } as never);
    return { hub, call };
  };
  it('a terminal failure: one hub.send, FAILED with the message log id', async () => {
    const { hub, call } = await run({ ok: false, retryable: false, id: 'm1' });
    await expect(call()).resolves.toMatchObject({ outcome: 'FAILED', channel: 'PUSH', messageLogId: 'm1', retryable: false });
    expect(hub.send).toHaveBeenCalledTimes(1);
  });
  it('ADDRESS_SUPPRESSED: one hub.send, SUPPRESSED', async () => {
    const { hub, call } = await run({ ok: false, error: 'ADDRESS_SUPPRESSED', retryable: false });
    await expect(call()).resolves.toMatchObject({ outcome: 'SUPPRESSED', channel: 'PUSH' });
    expect(hub.send).toHaveBeenCalledTimes(1);
  });
  it('a retryable failure: one hub.send, then the 502 RETRYABLE_FAILURE (key released), never a second push', async () => {
    const { hub, call } = await run({ ok: false, retryable: true, id: 'm2' });
    await expect(call()).rejects.toMatchObject({ status: 502, code: DIRECT_SEND_ERROR.RETRYABLE_FAILURE });
    expect(hub.send).toHaveBeenCalledTimes(1);
  });
  it('a success is still one hub.send (unchanged)', async () => {
    const { hub, call } = await run({ ok: true, id: 'm3' });
    await expect(call()).resolves.toMatchObject({ outcome: 'SENT', channel: 'PUSH' });
    expect(hub.send).toHaveBeenCalledTimes(1);
  });
  it('the intended order is kept: PUSH first, then the class order, each channel once (PUSH + SMS, both failing, SMS then none twice)', async () => {
    const hub = { config: async () => MESSAGING_CHANNELS_DEFAULT(), send: jest.fn(async () => ({ ok: false, retryable: false })) };
    const registry = new PortRegistry();
    new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), ON).onModuleInit();
    await registry.get('notify' as never, 'sendDirect')(base({ targets: [{ channel: 'SMS', kind: 'PHONE_E164', value: '+201000000001' }, push] }) as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'marketplace' } as never);
    expect((hub.send.mock.calls as any[]).map((c) => c[0].channel)).toEqual(['PUSH', 'SMS']);
  });
});

describe('BC-2 (F-3): sendDirect idempotency hash excludes issuedAt', () => {
  const ctx = { idempotencyKey: 'launch-notice:r1' };
  it('same logical message, new issuedAt: same hash (a re-run is a replay, not a 409)', () => {
    const a = sendDirectHashBody(base({ targets: [{ channel: 'EMAIL', ...email }], issuedAt: '2026-12-27T10:00:00.000Z' }), ctx);
    const b = sendDirectHashBody(base({ targets: [{ channel: 'EMAIL', ...email }], issuedAt: '2026-12-27T10:05:00.000Z' }), ctx);
    expect(a).toBe(b);
  });
  it('key order of the body does not matter', () => {
    const x = base({ recipient: email }); const y = Object.fromEntries(Object.entries(x).reverse());
    expect(sendDirectHashBody(x, ctx)).toBe(sendDirectHashBody(y, ctx));
  });
  it.each([['body', { body: 'Other' }], ['recipient', { recipient: { kind: 'EMAIL', value: 'b@example.test' } }], ['purpose', { purpose: 'OPS_LEAD_ALERT' }], ['templateId', { templateId: 'x' }], ['market', { market: 'AE' }], ['subject', { subject: 'S' }], ['targets value', { recipient: undefined, targets: [{ channel: 'EMAIL', kind: 'EMAIL', value: 'c@example.test' }] }]])('a different %s is a different hash (a key reused for another message is still a 409)', (_n, o) => {
    expect(sendDirectHashBody(base({ recipient: email, ...o }), ctx)).not.toBe(sendDirectHashBody(base({ recipient: email }), ctx));
  });
  it('is wired into the sendDirect op definition; the other ops are unchanged', () => {
    expect(typeof (PORT_DEFS as any).notify.ops.sendDirect.hashBody).toBe('function');
    expect(typeof (PORT_DEFS as any).notify.ops.sendSecure.hashBody).toBe('function');
  });
});

describe('BC-2 end to end through execIdempotent: a re-run replays, a reused key for another message is a 409', () => {
  const { execIdempotent } = pub;
  it('same key, new issuedAt: replayed answer, the handler ran once', async () => {
    const store = new pub.MemoryPortStateStore();
    const run = jest.fn(async () => ({ outcome: 'SENT' }));
    const k = 'launch-notice:r1';
    const first = await execIdempotent(store, 'notify.sendDirect', k, sendDirectHashBody(base({ recipient: email, issuedAt: '2026-12-27T10:00:00.000Z' })), run);
    const again = await execIdempotent(store, 'notify.sendDirect', k, sendDirectHashBody(base({ recipient: email, issuedAt: '2026-12-27T11:00:00.000Z' })), run);
    expect(first.replayed).toBe(false);
    expect(again).toMatchObject({ replayed: true, body: { outcome: 'SENT' } });
    expect(run).toHaveBeenCalledTimes(1);
    await expect(execIdempotent(store, 'notify.sendDirect', k, sendDirectHashBody(base({ recipient: email, body: 'Different' })), run)).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
  });
});
