/** P12-02-4a part-3 review P3-2 (W966): every distinct recipient of a request is budgeted (peek all, then spend all). Red first. */
import { PortRegistry } from './port-registry';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';
import { spendDirectSendBudget } from './direct-send-budget';
import { addressHash } from '../common/privacy-hash';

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
  it('nothing is spent when any recipient is blocked (peek all first): the free recipient and the shared scopes are unchanged', async () => {
    const s = setup();
    for (let n = 0; n < 20; n++) await s.call([ph(2)]);
    const l = s.limiter as SlidingWindowLimiter;
    const keys = (h: string) => [`ds:sendDirect:cp:marketplace:LEAD_ACK_AND_TEAM_NOTICE:m`, `ds:sendDirect:g:marketplace:LEAD_ACK_AND_TEAM_NOTICE:d`, `ds:sendDirect:rp:LEAD_ACK_AND_TEAM_NOTICE:${h}:h`];
    const free = addressHash(ph(1).value);
    const snap = () => [...keys(free)].map((k) => l.count(k, k.endsWith(':m') ? 60_000 : k.endsWith(':d') ? 86_400_000 : 3_600_000));
    const cp = l.count(keys(free)[0]!, 60_000);
    expect(cp).toBeGreaterThan(0); // not vacuous: the shared scope really is counted, so an unchanged value means "not spent"
    const before = snap();
    await expect(s.call([ph(1), { ...ph(2), channel: 'SMS' }])).rejects.toMatchObject({ status: 429 });
    expect(snap()).toEqual(before);
    expect(l.count(keys(free)[2]!, 3_600_000)).toBe(0); // the free number was never spent
  });
  it('the budget function takes several recipient hashes; the caller scope is spent once per request', async () => {
    const l = new SlidingWindowLimiter();
    await spendDirectSendBudget(l, { op: 'sendDirect', purpose: 'LEAD_ACK_AND_TEAM_NOTICE', caller: 'c', recipientHash: 'h1', recipientHashes: ['h2'] });
    expect(l.count('ds:sendDirect:cp:c:LEAD_ACK_AND_TEAM_NOTICE:m', 60_000)).toBe(1);
    expect(l.count('ds:sendDirect:rp:LEAD_ACK_AND_TEAM_NOTICE:h2:h', 3_600_000)).toBe(1);
  });
});

describe('budget level: a blocked scope AFTER spendable ones spends nothing (pins peek-all)', () => {
  const base = { op: 'sendDirect' as const, purpose: 'LEAD_ACK_AND_TEAM_NOTICE', caller: 'c' };
  const all = (l: SlidingWindowLimiter, hs: string[]) => hs.flatMap((h) => [`ds:sendDirect:rp:LEAD_ACK_AND_TEAM_NOTICE:${h}:h`, `ds:sendDirect:ra:${h}:d`]);
  it('second recipient at its cap: the first (spendable) recipient and the shared scopes stay at zero extra', async () => {
    const l = new SlidingWindowLimiter();
    for (let n = 0; n < 20; n++) await spendDirectSendBudget(l, { ...base, recipientHash: 'h2' });
    const shared = ['ds:sendDirect:cp:c:LEAD_ACK_AND_TEAM_NOTICE:m', 'ds:sendDirect:g:c:LEAD_ACK_AND_TEAM_NOTICE:d'];
    const sharedBefore = shared.map((k) => l.count(k, k.endsWith(':m') ? 60_000 : 86_400_000));
    await expect(spendDirectSendBudget(l, { ...base, recipientHash: 'h1', recipientHashes: ['h2'] })).rejects.toMatchObject({ status: 429 });
    expect(shared.map((k) => l.count(k, k.endsWith(':m') ? 60_000 : 86_400_000))).toEqual(sharedBefore);
    expect(l.count(all(l, ['h1'])[0]!, 3_600_000)).toBe(0); expect(l.count(all(l, ['h1'])[1]!, 86_400_000)).toBe(0);
  });
  it('the LAST scope (global per day) at its cap: the per-recipient scopes of a fresh recipient are not spent', async () => {
    const l = new SlidingWindowLimiter();
    const o = { budgets: { globalPerDay: 1 } };
    await spendDirectSendBudget(l, { ...base, recipientHash: 'hA' }, o);
    await expect(spendDirectSendBudget(l, { ...base, recipientHash: 'hB' }, o)).rejects.toMatchObject({ status: 429 });
    expect(l.count('ds:sendDirect:rp:LEAD_ACK_AND_TEAM_NOTICE:hB:h', 3_600_000)).toBe(0);
    expect(l.count('ds:sendDirect:cp:c:LEAD_ACK_AND_TEAM_NOTICE:m', 60_000)).toBe(1);
  });
});
