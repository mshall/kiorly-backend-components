import { ChannelRegistry, InAppAdapter, resolveProviderOrder, type HubMessage, type InAppSink } from './channel-registry';
import { MockAdapter } from './adapters';

const msg = (o: Partial<HubMessage> = {}): HubMessage => ({ channel: 'IN_APP', messageId: 'c1:1', to: 'user_42', templateId: 'clinic.staff_alert', locale: 'en', body: 'Hello', ...o });
const sink = () => { const rows = new Map<string, any>(); const s: InAppSink = { async deliver(i) { rows.set(i.messageId, i); return { ref: `inbox_${rows.size}` }; } }; return { s, rows }; };

describe('channel registry (MOCK_VALIDATED)', () => {
  it('existing adapters register unchanged and behave as before', async () => {
    const r = new ChannelRegistry().registerLegacy(new MockAdapter('SMS'));
    expect(r.channels()).toEqual(['SMS']);
    expect(await r.send(msg({ channel: 'SMS', to: '+201000000001' }))).toMatchObject({ ok: true });
    expect(await r.send(msg({ channel: 'SMS', to: '+201000000000' }))).toMatchObject({ ok: false, error: 'MOCK_BOUNCE' }); // the existing mock rule still applies
  });
  it('a new channel needs only registration; unknown channels are a result, duplicates are refused unless replaced', async () => {
    const r = new ChannelRegistry(); const { s } = sink(); r.register(new InAppAdapter(s));
    expect(await r.send(msg())).toMatchObject({ ok: true, provider: 'in-app' });
    expect(await r.send(msg({ channel: 'VOICE' }))).toMatchObject({ ok: false, error: 'CHANNEL_NOT_REGISTERED', retryable: false });
    expect(() => r.register(new InAppAdapter(s))).toThrow(/already registered/); expect(() => r.register(new InAppAdapter(s), { replace: true })).not.toThrow();
    expect(() => r.register({ channel: 'bad id', mode: 'mock', send: async () => ({ ok: true, providerRef: 'x' }) })).toThrow(/invalid channel id/);
  });
  it('a throwing adapter is contained', async () => {
    const r = new ChannelRegistry().register({ channel: 'VOICE', mode: 'mock', send: async () => { throw new Error('x'); } });
    expect(await r.send(msg({ channel: 'VOICE' }))).toMatchObject({ ok: false, error: 'PROVIDER_ERROR' });
  });
  describe('IN_APP', () => {
    it('is idempotent on messageId (the same id reaches the inbox once)', async () => {
      const { s, rows } = sink(); const a = new InAppAdapter(s); await a.send(msg()); await a.send(msg()); expect(rows.size).toBe(1);
    });
    it('refuses a phone number or e-mail as recipient (user reference only) and a missing message id', async () => {
      const a = new InAppAdapter(sink().s);
      expect(await a.send(msg({ to: 'a@b.test' }))).toMatchObject({ ok: false, recipientRejected: true });
      expect(await a.send(msg({ to: '+201000000001' }))).toMatchObject({ ok: false, recipientRejected: true });
      expect(await a.send(msg({ messageId: undefined }))).toMatchObject({ ok: false, error: 'IN_APP_MESSAGE_ID_REQUIRED' });
    });
    it('keeps only short scalar data values (no nested object, no long free text)', async () => {
      const { s, rows } = sink(); await new InAppAdapter(s).send(msg({ data: { appointmentId: 'apt_1', n: 3, ok: true, nested: { a: 1 }, essay: 'x'.repeat(200) } }));
      expect(rows.get('c1:1').data).toEqual({ appointmentId: 'apt_1', n: 3, ok: true });
    });
    it('a sink failure is a result, not an exception', async () => {
      expect(await new InAppAdapter({ deliver: async () => { throw new Error('db down'); } }).send(msg())).toMatchObject({ ok: false, error: 'PROVIDER_ERROR' });
    });
  });
});

describe('provider selection precedence: tenant > country > default', () => {
  const base = { channel: 'SMS', defaults: ['aggregator-a'], markets: { EG: { SMS: { providers: ['aggregator-b', 'twilio'] } } }, tenants: { clinicX: { SMS: { providers: ['twilio'] } } }, allowed: ['aggregator-a', 'aggregator-b', 'twilio'] };
  it('tenant wins, then country, then default', () => {
    expect(resolveProviderOrder({ ...base, tenantId: 'clinicX', market: 'EG' })).toMatchObject({ providers: ['twilio'], source: 'tenant' });
    expect(resolveProviderOrder({ ...base, tenantId: 'other', market: 'eg' })).toMatchObject({ providers: ['aggregator-b', 'twilio'], source: 'market' });
    expect(resolveProviderOrder({ ...base, tenantId: 'other', market: 'AE' })).toMatchObject({ providers: ['aggregator-a'], source: 'default' });
    expect(resolveProviderOrder({ ...base })).toMatchObject({ source: 'default' });
  });
  it('a tenant layer naming an unapproved provider is ignored and reported; the next layer applies', () => {
    const r = resolveProviderOrder({ ...base, tenants: { clinicX: { SMS: { providers: ['shady-gateway'] } } }, tenantId: 'clinicX', market: 'EG' });
    expect(r).toMatchObject({ source: 'market', ignored: ['shady-gateway'] });
  });
  it('a channel the tenant did not configure falls through; duplicates are removed', () => {
    expect(resolveProviderOrder({ ...base, channel: 'EMAIL', tenantId: 'clinicX', market: 'EG', defaults: ['ses'] })).toMatchObject({ providers: ['ses'], source: 'default' });
    expect(resolveProviderOrder({ ...base, tenants: { t: { SMS: { providers: ['twilio', 'twilio'] } } }, tenantId: 't' }).providers).toEqual(['twilio']);
  });
});
