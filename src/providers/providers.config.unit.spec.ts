import { SecretResolver, validateChannelConfig, type ChannelConfigDoc } from '../channel-config/channel-config-public';
import { effectiveMode, resolveAdapter } from './providers.config';
import { providers } from '@kiorly/engines';
const { FixtureTransport, FAMILIES } = providers; const { mapsFamily } = providers.maps;
import { PROVIDERS } from '../channel-config/provider-catalog';

const secrets = new SecretResolver([{ store: 'env', get: async (n) => ({ MAPS_KEY: 'FAKE-KEY-000' } as Record<string, string>)[n] ?? null }]);
const doc = (mode: string, extra: Record<string, unknown> = {}): ChannelConfigDoc => ({ version: 1, environment: 'staging', channels: { maps: { mode, order: ['google_geocoding'], providers: { google_geocoding: { apiKey: 'env:MAPS_KEY', ...extra } } } } } as never);

describe('provider configuration through the channel-config layer', () => {
  it('validates family channels: modes by environment, secret references only, unknown fields', () => {
    const env = { CHANNEL_ENV: 'staging' };
    expect(validateChannelConfig(doc('sandbox'), env).problems).toEqual([]);
    expect(validateChannelConfig(doc('live'), env).problems.join(' ')).toContain('live is only allowed in prod');
    expect(validateChannelConfig(doc('sandbox', { apiKey: 'AIzaSyFAKEFAKEFAKEFAKEFAKEFAKEFAKEFAKE123' }), env).problems.join(' ')).toContain('secret REFERENCE');
    expect(validateChannelConfig(doc('sandbox', { bogus: 'x' }), env).problems.join(' ')).toContain('unknown field');
    expect(validateChannelConfig({ version: 1, environment: 'staging', channels: { fax: { mode: 'simulated' } } }, env).problems.join(' ')).toContain('unknown channel');
    expect(validateChannelConfig({ version: 1, environment: 'staging', channels: {} }, env).warnings.filter((w) => /push|maps/.test(w))).toEqual([]);
  });
  it('every vendor adapter has a catalogue entry and every catalogue provider of a family channel has an adapter', () => {
    for (const f of FAMILIES) {
      const ids = PROVIDERS.filter((p) => p.channel === f.channel).map((p) => p.id).sort();
      expect(Object.keys(f.vendors).sort()).toEqual(ids);
      for (const [id, d] of Object.entries(f.vendors)) expect(d.meta.id).toBe(id);
    }
    expect(PROVIDERS.filter((p) => !['payments', 'whatsapp_messages', 'whatsapp_bot', 'email', 'sms'].includes(p.channel)).every((p) => /FIXTURE_TESTED/.test(p.note ?? ''))).toBe(true);
  });
  it('simulated or no document resolves the fixture; a real mode resolves the vendor with secrets resolved from references', async () => {
    const ft = new FixtureTransport([{ url: '/maps/api/geocode/json', reply: { json: { status: 'ZERO_RESULTS' } } }]);
    expect((await resolveAdapter(mapsFamily, { doc: null, secrets, env: { CHANNEL_ENV: 'dev' } })).adapterId).toBe('fixture');
    const r = await resolveAdapter(mapsFamily, { doc: doc('sandbox'), secrets, transport: ft.transport });
    expect(r).toMatchObject({ adapterId: 'google_geocoding', mode: 'sandbox' });
    await r.adapter.geocode({ governorate: 'Cairo', district: 'x' } as never); expect(ft.last().url).toContain('key=FAKE-KEY-000');
  });
  it('never falls back to the fixture: an unresolved secret or an unknown provider is an error in a real mode', async () => {
    const d = doc('sandbox'); (d.channels.maps!.providers!.google_geocoding as Record<string, string>).apiKey = 'env:NOT_THERE';
    await expect(resolveAdapter(mapsFamily, { doc: d, secrets })).rejects.toMatchObject({ code: 'SECRET_UNRESOLVED' });
    await expect(resolveAdapter(mapsFamily, { doc: { version: 1, environment: 'staging', channels: { maps: { mode: 'sandbox', order: ['nope'] } } } as never, secrets })).rejects.toMatchObject({ code: 'NOT_CONFIGURED' });
  });
  it('an ops override can only lower the documented mode', () => {
    expect(effectiveMode('live', 'simulated')).toBe('simulated'); expect(effectiveMode('sandbox', 'live')).toBe('sandbox'); expect(effectiveMode('sandbox', null)).toBe('sandbox');
  });
});
