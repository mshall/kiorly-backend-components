import { validateChannelConfig } from '../channel-config/channel-config-public';
import { providerOrderFor, rateFor, setCommsSettings } from '../channel-config/comms-settings';
import { orderChain } from '../messaging/adapters';
import { attemptCost, smsSegments } from './comms-cost';

/** ADR-101 hub extras: provider order per purpose and the rate card in the channel document; cost per message. */
describe('channel document: purposeOrder and rates', () => {
  const env = { CHANNEL_ENV: 'dev' };
  const doc = (sms: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({ version: 1, environment: 'dev', channels: { sms: { mode: 'simulated', ...sms }, ...extra } });
  const problems = (d: unknown) => validateChannelConfig(d, env).problems;

  it('accepts a per-purpose provider order and a rate card on the messaging channels', () => {
    expect(problems(doc({ purposeOrder: { OTP: ['twilio', 'aggregator'] }, rates: { aggregator: { currency: 'EGP', perUnitMinor: 25 }, default: { currency: 'EGP', perMessageMinor: 30 } } }))).toEqual([]);
  });
  it('refuses unknown purposes and providers, empty or duplicate orders, bad currency and amounts, and the keys on non-messaging channels', () => {
    const p = (sms: Record<string, unknown>) => problems(doc(sms)).join(' | ');
    expect(p({ purposeOrder: { NOT_A_PURPOSE: ['twilio'] } })).toMatch(/unknown purpose/);
    expect(p({ purposeOrder: { OTP: ['carrier-pigeon'] } })).toMatch(/unknown provider/);
    expect(p({ purposeOrder: { OTP: [] } })).toMatch(/non-empty array/);
    expect(p({ purposeOrder: { OTP: ['twilio', 'twilio'] } })).toMatch(/duplicate provider/);
    expect(p({ rates: { aggregator: { currency: 'egp', perUnitMinor: 25 } } })).toMatch(/ISO 4217/);
    expect(p({ rates: { aggregator: { currency: 'EGP', perUnitMinor: -1 } } })).toMatch(/whole number/);
    expect(p({ rates: { aggregator: { currency: 'EGP', perUnitMinor: 2.5 } } })).toMatch(/whole number/);
    expect(p({ rates: { aggregator: { currency: 'EGP' } } })).toMatch(/needs perMessageMinor or perUnitMinor/);
    expect(p({ rates: { nobody: { currency: 'EGP', perMessageMinor: 1 } } })).toMatch(/unknown provider/);
    expect(problems({ version: 1, environment: 'dev', channels: { payments: { mode: 'simulated', rates: { default: { currency: 'EGP', perMessageMinor: 1 } } } } }).join(' ')).toMatch(/only allowed on whatsapp_messages, email, sms/);
  });
  it('runtime settings: order and rate per hub channel; default rate line; nothing without a document', () => {
    setCommsSettings(null);
    expect(providerOrderFor('SMS', 'OTP')).toBeUndefined(); expect(rateFor('SMS', 'twilio')).toBeUndefined();
    setCommsSettings(doc({ purposeOrder: { OTP: ['twilio', 'aggregator'] }, rates: { twilio: { currency: 'USD', perUnitMinor: 7 }, default: { currency: 'EGP', perUnitMinor: 25 } } }) as never);
    expect(providerOrderFor('SMS', 'OTP')).toEqual(['twilio', 'aggregator']);
    expect(providerOrderFor('SMS', 'APPOINTMENT_REMINDER')).toBeUndefined();
    expect(providerOrderFor('WEB_PUSH', 'OTP')).toBeUndefined();
    expect(rateFor('SMS', 'twilio')).toEqual({ currency: 'USD', perUnitMinor: 7 });
    expect(rateFor('SMS', undefined)).toEqual({ currency: 'EGP', perUnitMinor: 25 });
    expect(rateFor('EMAIL', 'ses')).toBeUndefined();
    setCommsSettings(null);
  });
});

describe('failover chain order and cost', () => {
  it('orderChain puts the listed providers first and keeps every other provider after them, in its own order', () => {
    const chain = [{ provider: 'aggregator' }, { provider: 'twilio' }, { provider: 'gateway' }];
    expect(orderChain(chain, ['twilio']).map((c) => c.provider)).toEqual(['twilio', 'aggregator', 'gateway']);
    expect(orderChain(chain, ['gateway', 'twilio']).map((c) => c.provider)).toEqual(['gateway', 'twilio', 'aggregator']);
    expect(orderChain(chain, undefined)).toBe(chain);
    expect(orderChain(chain, ['unknown']).map((c) => c.provider)).toEqual(['aggregator', 'twilio', 'gateway']);
  });
  it('SMS segments: GSM-7 160/153, extension characters count twice, UCS-2 (Arabic) 70/67', () => {
    expect(smsSegments('a'.repeat(160))).toBe(1); expect(smsSegments('a'.repeat(161))).toBe(2); expect(smsSegments('a'.repeat(306))).toBe(2); expect(smsSegments('a'.repeat(307))).toBe(3);
    expect(smsSegments('€'.repeat(80))).toBe(1); expect(smsSegments('€'.repeat(81))).toBe(2);
    expect(smsSegments('م'.repeat(70))).toBe(1); expect(smsSegments('م'.repeat(71))).toBe(2); expect(smsSegments('م'.repeat(134))).toBe(2);
  });
  it('cost = per message + per unit x units; no rate = no cost (never invented); non-SMS channels count one unit', () => {
    expect(attemptCost('SMS', 'م'.repeat(71), { currency: 'EGP', perMessageMinor: 5, perUnitMinor: 25 })).toEqual({ units: 2, costMinor: 55, currency: 'EGP' });
    expect(attemptCost('WHATSAPP', 'x'.repeat(5000), { currency: 'EGP', perMessageMinor: 40 })).toEqual({ units: 1, costMinor: 40, currency: 'EGP' });
    expect(attemptCost('SMS', 'hi', undefined)).toEqual({ units: 1, costMinor: null, currency: null });
  });
});

describe('supplier order link (contracts 1.43.0) rendering', () => {
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  const { render, templateOf, withLinks } = require('./comms-templates') as typeof import('./comms-templates');
  const tpl = templateOf('pharmacy.supplier_order')!;
  const vars = { org: 'Nile Pharmacy', reference: 'PO-1042', link: 'sl1.abc_DEF-123', date: '9 March 2027' };
  it('with the product page host set, the token becomes a URL on that host; without it the token never appears and the portal wording is used', () => {
    const withHost = render(tpl, 'en', withLinks(tpl.key, vars, { COMMS_LINK_BASE_URL_PHARMACY: 'https://pharmacy.example/o/' })).text;
    expect(withHost).toContain('https://pharmacy.example/o/sl1.abc_DEF-123'); expect(withHost).toContain('9 March 2027'); expect(withHost).not.toMatch(/supplier portal/);
    const noHost = render(tpl, 'en', withLinks(tpl.key, vars, {})).text;
    expect(noHost).not.toContain('sl1.abc'); expect(noHost).toMatch(/supplier portal/);
    expect(render(tpl, 'en', withLinks(tpl.key, vars, { COMMS_LINK_BASE_URL_PHARMACY: 'http://insecure.example/o/' })).text).not.toContain('sl1.abc');
    const noLink = render(tpl, 'ar', withLinks(tpl.key, { org: 'صيدلية النيل', reference: 'PO-1042' }, { COMMS_LINK_BASE_URL_PHARMACY: 'https://pharmacy.example/o/' })).text;
    expect(noLink).toContain('PO-1042'); expect(noLink).not.toContain('https://');
  });
});
