/** P12-02-4a part-3 review P3-3 (W966): a retryable sendDirect failure is not stored as a final answer (the durable retry must reach the handler again). Red first. */
import { PortRegistry } from './port-registry';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';
import { execIdempotent } from './idempotent-exec';
import { MemoryPortStateStore } from './port-state-store';

const mk = (results: Array<Record<string, unknown>>) => {
  const q = [...results]; const hub = { config: async () => ({ failoverOrder: { TRANSACTIONAL: ['WHATSAPP'] } }), send: jest.fn(async () => (q.length > 1 ? q.shift()! : q[0]!)) };
  const registry = new PortRegistry();
  new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), { SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE: 'true' }).onModuleInit();
  const input = { purpose: 'WA_BOOKING_REPLY', templateId: 't', locale: 'en', market: 'EG', recipient: { kind: 'PHONE_E164', value: '+201000000001' }, variables: {}, body: 'x', issuedAt: new Date().toISOString() };
  const store = new MemoryPortStateStore();
  const call = () => execIdempotent(store, 'notify.sendDirect', 'k1', 'h', async () => registry.get('notify' as never, 'sendDirect')(input as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'm' } as never));
  return { hub, call };
};
describe('P3-3', () => {
  it('a retryable failure is an error (key released); the retry with the same key reaches the handler and can succeed', async () => {
    const t = mk([{ ok: false, id: 'l1', retryable: true, error: 'THROTTLED' }, { ok: true, id: 'l2' }]);
    await expect(t.call()).rejects.toMatchObject({ status: 502 });
    expect((await t.call()).body).toMatchObject({ outcome: 'SENT' });
    expect(t.hub.send).toHaveBeenCalledTimes(2);
  });
  it('terminal failures, suppression and a dead token stay final answers', async () => {
    for (const r of [{ ok: false, id: 'l', retryable: false, error: 'BAD' }, { ok: false, id: 'l', retryable: false, error: 'ADDRESS_SUPPRESSED' }, { ok: false, id: 'l', retryable: false, invalidToken: true, error: 'INVALID_TOKEN' }, { ok: false, id: 'l', retryable: true, invalidToken: true, error: 'INVALID_TOKEN' }]) {
      const t = mk([r]);
      const a1 = await t.call(); const a2 = await t.call();
      expect(a2.replayed).toBe(true); expect(a1.body).toMatchObject({ outcome: expect.stringMatching(/FAILED|SUPPRESSED/) });
      expect(t.hub.send).toHaveBeenCalledTimes(1);
    }
  });
});
