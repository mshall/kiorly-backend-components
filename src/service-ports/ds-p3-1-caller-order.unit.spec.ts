/** P12-02-4a part-3 review P3-1 (W966): the owner honours the per-purpose channel order of the sends it replaces: one-time code WhatsApp first, reveal link e-mail first. Red first. */
import { PortRegistry } from './port-registry';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';

const order = { failoverOrder: { TRANSACTIONAL: ['WHATSAPP', 'SMS', 'EMAIL'], SECURITY: ['SMS', 'WHATSAPP'] } };
const run = async (purpose: string, targets: unknown[], results: Array<Record<string, unknown>>) => {
  const channels: string[] = []; const q = [...results];
  const hub = { config: async () => order, send: async (m: any) => { channels.push(m.channel); return (q.length > 1 ? q.shift() : q[0]) as any; } };
  const registry = new PortRegistry();
  new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), { SEPARATION_PORT_NOTIFY_SENDSECURE_SERVE: 'true' }).onModuleInit();
  await (registry.get('notify' as never, 'sendSecure')({ purpose, templateId: 't', locale: 'en', market: 'EG', targets, variables: {}, body: 'x' } as never, { port: 'notify', op: 'sendSecure', remote: true, caller: 'marketplace', deadlineAtMs: Date.now() + 6000 } as never) as Promise<unknown>).catch(() => undefined);
  return channels;
};
const P = { kind: 'PHONE_E164', value: '+201000000001' }, E = { kind: 'EMAIL', value: 'a@example.invalid' };
const t = (...c: Array<[string, any]>) => c.map(([channel, r]) => ({ channel, ...r }));
const fail = [{ ok: false, id: 'l', retryable: false, error: 'X' }];

describe('P3-1 per-purpose channel order', () => {
  it('one-time code: WhatsApp first, then SMS (never the configured SECURITY order SMS first)', async () => {
    expect(await run('LEAD_REVEAL_OTP', t(['SMS', P], ['WHATSAPP', P]), fail)).toEqual(['WHATSAPP', 'SMS']);
  });
  it('reveal link: e-mail first, then WhatsApp, then SMS, filtered to the targets given', async () => {
    expect(await run('LEAD_REVEAL_LINK', t(['SMS', P], ['WHATSAPP', P], ['EMAIL', E]), fail)).toEqual(['EMAIL', 'WHATSAPP', 'SMS']);
    expect(await run('LEAD_REVEAL_LINK', t(['SMS', P], ['WHATSAPP', P]), fail)).toEqual(['WHATSAPP', 'SMS']);
  });
});
