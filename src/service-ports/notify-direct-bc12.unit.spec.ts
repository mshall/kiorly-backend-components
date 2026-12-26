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
  it('several targets still follow the class order (the order sorts, it does not widen): SECURITY with [EMAIL, SMS] tries SMS only', async () => {
    const call = setup();
    await call('sendDirect', base({ targets: [{ channel: 'EMAIL', ...email }, { channel: 'SMS', kind: 'PHONE_E164', value: '+201000000001' }] }));
    expect(sent.map((m) => m.channel)).toEqual(['SMS']);
  });
  it('PUSH among several targets is always tried (not part of the person-channel order)', async () => {
    const call = setup();
    await call('sendDirect', base({ targets: [{ channel: 'EMAIL', ...email }, { channel: 'PUSH', kind: 'DEVICE_TOKEN', value: 'tok_synthetic_abcdefghij' }] }));
    expect(sent.map((m) => m.channel)).toEqual(['PUSH']);
  });
  it('zero eligible channels among several targets is a 422 DIRECT_SEND_NO_ELIGIBLE_CHANNEL (non-retryable), nothing sent', async () => {
    const hub = { config: async () => ({ failoverOrder: { TRANSACTIONAL: [], SECURITY: [], REMINDER: [], MARKETING: [] } }), send: jest.fn(async (m: any) => { sent.push(m); return { ok: true, id: 'x' }; }) };
    const registry = new PortRegistry();
    new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), ON).onModuleInit();
    await expect(registry.get('notify' as never, 'sendDirect')(base({ targets: [{ channel: 'EMAIL', ...email }, { channel: 'SMS', kind: 'PHONE_E164', value: '+201000000001' }] }) as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'marketplace' } as never))
      .rejects.toMatchObject({ status: 422, code: DIRECT_SEND_ERROR.NO_ELIGIBLE_CHANNEL });
    expect(sent).toHaveLength(0);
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
  it.each([['body', { body: 'Other' }], ['recipient', { recipient: { kind: 'EMAIL', value: 'b@example.test' } }], ['purpose', { purpose: 'OPS_LEAD_ALERT' }], ['templateId', { templateId: 'x' }], ['market', { market: 'AE' }], ['subject', { subject: 'S' }]])('a different %s is a different hash (a key reused for another message is still a 409)', (_n, o) => {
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
