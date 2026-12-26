/** P12-02-4a part-3 review P3-2 (W966): every distinct recipient of a request is budgeted (peek all, then spend all). Red first. */
import { PortRegistry } from './port-registry';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';
import { spendDirectSendBudget } from './direct-send-budget';

const hub = { config: async () => ({ failoverOrder: { TRANSACTIONAL: ['WHATSAPP', 'SMS', 'EMAIL'] } }), send: async () => ({ ok: true, id: 'l' }) };
const setup = () => {
  const registry = new PortRegistry(); const limiter = new SlidingWindowLimiter();
  new NotifyDirectHandlers(registry, hub as never, undefined, limiter, { SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE: 'true' }).onModuleInit();
  return { limiter, call: (targets: unknown[]) => registry.get('notify' as never, 'sendDirect')({ purpose: 'LEAD_ACK_AND_TEAM_NOTICE', templateId: 't', locale: 'en', market: 'EG', targets, variables: {}, body: 'x', issuedAt: new Date().toISOString() } as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'marketplace' } as never) };
};
const ph = (n: number) => ({ channel: 'WHATSAPP', kind: 'PHONE_E164', value: `+20100000${String(n).padStart(4, '0')}` });
describe('P3-2', () => {
  it('a second target to a different number is budgeted: once that number is at its cap, a request that includes it is refused', async () => {
    const s = setup();
    for (let n = 0; n < 20; n++) await s.call([ph(2)]); // number 2 reaches its hourly cap
    await expect(s.call([ph(1), { ...ph(2), channel: 'SMS' }])).rejects.toMatchObject({ status: 429 });
  });
  it('nothing is spent when any recipient is blocked (peek all first)', async () => {
    const s = setup();
    for (let n = 0; n < 20; n++) await s.call([ph(2)]);
    const before = (s.limiter as any).count?.('ds:sendDirect:cp:marketplace:LEAD_ACK_AND_TEAM_NOTICE:m', 60_000);
    await (s.call([ph(1), { ...ph(2), channel: 'SMS' }]) as Promise<unknown>).catch(() => undefined);
    expect((s.limiter as any).count('ds:sendDirect:cp:marketplace:LEAD_ACK_AND_TEAM_NOTICE:m', 60_000)).toBe(before);
  });
  it('the budget function takes several recipient hashes; the caller scope is spent once per request', async () => {
    const l = new SlidingWindowLimiter();
    await spendDirectSendBudget(l, { op: 'sendDirect', purpose: 'LEAD_ACK_AND_TEAM_NOTICE', caller: 'c', recipientHash: 'h1', recipientHashes: ['h2'] });
    expect(l.count('ds:sendDirect:cp:c:LEAD_ACK_AND_TEAM_NOTICE:m', 60_000)).toBe(1);
    expect(l.count('ds:sendDirect:rp:LEAD_ACK_AND_TEAM_NOTICE:h2:h', 3_600_000)).toBe(1);
  });
});
