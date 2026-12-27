/** P12-02-4a review R1 (W966, Kimi C3b): the mock MessageLog row of a SECURITY purpose never keeps the code or the bearer link, whatever shape the caller sends. Synthetic values. Red first. */
import { PortRegistry } from './port-registry';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';
import { maskSecurityBody } from '../common/ports/direct-send-port';

const LINK = 'https://example.invalid/reveal/abc#tok_SYNTHETICfragmentSECRET9z';
const sent: any[] = [];
const hub = { config: async () => ({ failoverOrder: { TRANSACTIONAL: ['WHATSAPP', 'SMS', 'EMAIL'], SECURITY: ['WHATSAPP', 'SMS', 'EMAIL'] } }), send: async (m: any) => { sent.push(m); return { ok: true, id: 'log_1' }; }, receive: async () => ({ id: 'x' }) };
const call = async (i: unknown) => {
  const registry = new PortRegistry();
  new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), { SEPARATION_PORT_NOTIFY_SENDSECURE_SERVE: 'true' }).onModuleInit();
  return registry.get('notify' as never, 'sendSecure')(i as never, { port: 'notify', op: 'sendSecure', remote: true, caller: 'marketplace', deadlineAtMs: Date.now() + 6000 } as never);
};
const base = (o: Record<string, unknown>) => ({ templateId: 't', locale: 'en', market: 'EG', recipient: { kind: 'PHONE_E164', value: '+201000000001' }, ...o });
beforeEach(() => { sent.length = 0; });

describe('R1: masking is chosen by purpose, never by variable names', () => {
  it('the REAL reveal-link shape (link only inside body, NO variables, token in the fragment) keeps no link in the mock row', async () => {
    await call(base({ purpose: 'LEAD_REVEAL_LINK', body: `Open ${LINK}` }));
    expect(sent[0].body).toContain(LINK);                 // the adapter still gets the real body
    expect(String(sent[0].logBody)).not.toContain('tok_SYNTHETIC');
    expect(String(sent[0].logBody)).not.toContain('example.invalid');
  });
  it('a differently named variable still leaks nothing', async () => {
    await call(base({ purpose: 'LEAD_REVEAL_OTP', body: 'code 731904', variables: { x: '731904' } }));
    expect(String(sent[0].logBody)).not.toContain('731904');
  });
  it('maskSecurityBody(purpose, body): a fixed placeholder for the two secret purposes, the body unchanged otherwise', () => {
    expect(maskSecurityBody('LEAD_REVEAL_LINK', `Open ${LINK}`)).not.toContain('SYNTHETIC');
    expect(maskSecurityBody('LEAD_REVEAL_OTP', 'code 731904')).not.toContain('731904');
    expect(maskSecurityBody('AI_COST_ALERT', 'cost alert body')).toBe('cost alert body');
  });
});
