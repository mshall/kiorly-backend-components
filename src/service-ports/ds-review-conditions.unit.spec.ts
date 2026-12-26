/** P12-02-4a review conditions C-1..C-4 (W966) built into the part-3 handlers and contracts. Synthetic data. Red first. */
import { randomBytes } from 'node:crypto';
import { PortRegistry } from './port-registry';
import { PortError } from './port-contract';
import { PortServerController } from './port-server';
import { MemoryPortStateStore } from './port-state-store';
import { signPortRequest } from './port-signing';
import { PORT_PATH_PREFIX } from './service-ports-public';
import { NotifyDirectHandlers } from './notify-direct-handlers';
import { SlidingWindowLimiter } from '../common/rate-limit';
import { assertReceiveInboundInput, assertSendDirectInput, assertSendSecureInput } from '../common/ports/direct-send-port';

const PHONE = '+201000000001';
const sent: any[] = [];
const hub = { config: async () => ({ failoverOrder: { TRANSACTIONAL: ['WHATSAPP', 'SMS', 'EMAIL'], REMINDER: ['WHATSAPP'], SECURITY: ['WHATSAPP', 'SMS', 'EMAIL'] } }), send: async (m: any) => { sent.push(m); return { ok: true, id: 'log_1' }; } };
const callDirect = async (purpose: string, extra: Record<string, unknown> = {}) => {
  const registry = new PortRegistry();
  new NotifyDirectHandlers(registry, hub as never, undefined, new SlidingWindowLimiter(), { SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE: 'true' }).onModuleInit();
  return registry.get('notify' as never, 'sendDirect')({ purpose, templateId: 't', locale: 'en', market: 'EG', recipient: { kind: 'PHONE_E164', value: PHONE }, variables: {}, issuedAt: new Date().toISOString(), body: 'hi', ...extra } as never, { port: 'notify', op: 'sendDirect', remote: true, caller: 'marketplace' } as never);
};
beforeEach(() => { sent.length = 0; });

describe('C-1 conversational is derived from the purpose by the owner', () => {
  it.each([['WA_BOOKING_REPLY', true], ['AI_ASSISTANT_REPLY', true], ['AVAILABILITY_NOTICE', false], ['OPS_LEAD_ALERT', false], ['AI_COST_ALERT', false]])('%s -> conversational %s', async (purpose, want) => {
    await callDirect(purpose as string);
    expect(sent[0].conversational === true).toBe(want);
  });
});
describe('C-2 recipient kind and channel are checked together', () => {
  const t = (channel: string, kind: string, value: string) => ({ purpose: 'LEAD_ACK_AND_TEAM_NOTICE', templateId: 't', locale: 'en', market: 'EG', targets: [{ channel, kind, value }], variables: {}, body: 'x', issuedAt: new Date().toISOString() });
  it('refuses mismatches on sendDirect', () => {
    expect(() => assertSendDirectInput(t('EMAIL', 'PHONE_E164', PHONE))).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => assertSendDirectInput(t('WHATSAPP', 'EMAIL', 'a@example.invalid'))).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => assertSendDirectInput(t('SMS', 'DEVICE_TOKEN', 'tok_abcdefghij'))).toThrow(expect.objectContaining({ status: 400 }));
    expect(() => assertSendDirectInput(t('PUSH', 'PHONE_E164', PHONE))).toThrow(expect.objectContaining({ status: 400 }));
  });
  it('accepts the valid pairs', () => {
    expect(() => assertSendDirectInput(t('PUSH', 'DEVICE_TOKEN', 'tok_abcdefghij'))).not.toThrow();
    expect(() => assertSendDirectInput(t('SMS', 'PHONE_E164', PHONE))).not.toThrow();
    expect(() => assertSendDirectInput(t('EMAIL', 'EMAIL', 'a@example.invalid'))).not.toThrow();
  });
  it('refuses mismatches on sendSecure', () => {
    expect(() => assertSendSecureInput({ purpose: 'LEAD_REVEAL_OTP', templateId: 't', locale: 'en', market: 'EG', targets: [{ channel: 'SMS', kind: 'EMAIL', value: 'a@example.invalid' }], variables: {}, body: 'x' })).toThrow(expect.objectContaining({ status: 400 }));
  });
});
describe('C-3 receiveInbound providerRef parity with the route it replaces', () => {
  it('accepts any printable non-space provider message id up to 200 characters, refuses spaces and control characters', () => {
    expect(() => assertReceiveInboundInput({ channel: 'WHATSAPP', from: PHONE, text: 'hi', providerRef: 'wamid.AB+/cd==:1' })).not.toThrow();
    expect(() => assertReceiveInboundInput({ channel: 'WHATSAPP', from: PHONE, text: 'hi', providerRef: 'has space' })).toThrow();
    expect(() => assertReceiveInboundInput({ channel: 'WHATSAPP', from: PHONE, text: 'hi', providerRef: 'x\u0007y' })).toThrow();
  });
});
describe('C-4 a 429 carries Retry-After over HTTP', () => {
  const SECRET = randomBytes(24).toString('hex'); const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_NOTIFY_SERVE']) saved[k] = process.env[k]; process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_NOTIFY_SERVE = 'true'; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  it('sets the header from extra.retryAfterSec', async () => {
    const registry = new PortRegistry(); registry.register('notify' as never, 'sendDirect', async () => { throw new PortError(429, 'DIRECT_SEND_RATE_LIMITED', 'rate limited', { retryAfterSec: 7 }, undefined, false); });
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const body = '{}'; const s = signPortRequest({ caller: 'marketplace', secret: SECRET, method: 'POST', path: `${PORT_PATH_PREFIX}/notify/sendDirect`, body });
    const headers: Record<string, string> = {}; let status = 0; const res: any = { status(n: number) { status = n; return res; }, json() {}, setHeader(k: string, v: string) { headers[k.toLowerCase()] = String(v); } };
    await ctl.handle('notify', 'sendDirect', { rawBody: Buffer.from(body), headers: { ...Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), 'idempotency-key': 'k2' }, body: {} }, res);
    expect(status).toBe(429); expect(headers['retry-after']).toBe('7');
  });
});
