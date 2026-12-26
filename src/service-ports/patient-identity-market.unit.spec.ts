import { PortRegistry } from './port-registry';
import { SharedPortHandlers } from './shared-port-handlers';
import { PATIENT_MARKET_SIGNAL_VAR, asMarketCode, defaultPatientIdentityMarket, isPatientMarketSignalOff, type PatientIdentityMarketResolver } from './patient-identity-market';

/** W577: the owner answer of patient-identity.resolveSubject states the profile market (moved from the Marketplace wrapper of W573; same behaviour, one copy). */
const setup = (profile: unknown, marketOf?: PatientIdentityMarketResolver) => {
  const registry = new PortRegistry();
  const patients = { profileBySub: jest.fn(async () => profile) };
  const h = new SharedPortHandlers(registry, patients as never, {} as never, {} as never, {} as never, marketOf);
  h.onModuleInit();
  return { patients, call: (sub: string) => registry.get('patient-identity', 'resolveSubject')({ sub }, {} as never) };
};
const row = (market: unknown) => ({ sub: 's1', preferredLocale: 'ar', phone: '+20100', nameEn: 'A B', market });
const base = (sub: string) => ({ exists: true, sub, locale: 'ar', profileComplete: true });

describe('patient-identity.resolveSubject states the owner market (W577)', () => {
  afterEach(() => { delete process.env[PATIENT_MARKET_SIGNAL_VAR]; });

  it('adds market for an existing subject and keeps every other field', async () => {
    const t = setup({ ...row('AE'), sub: 's1' });
    expect(await t.call('s1')).toEqual({ ...base('s1'), market: 'AE' });
    expect(t.patients.profileBySub).toHaveBeenCalledWith('s1');
  });

  it('normalises case and never invents a market (unknown subject, no value, unusable value)', async () => {
    expect(await setup({ ...row('sa') }).call('s1')).toEqual({ ...base('s1'), market: 'SA' });
    expect(await setup(null).call('s2')).toEqual({ exists: false });
    for (const m of [null, undefined, 'EGY', '', 'E1', 7]) expect(await setup(row(m)).call('s1')).toEqual(base('s1'));
  });

  it('KIORLY_BOOKING_SEND_PATIENT_MARKET=false (also 0, off, no) states nothing: the previous answer', async () => {
    for (const v of ['false', '0', 'off', 'No']) {
      process.env[PATIENT_MARKET_SIGNAL_VAR] = v;
      expect(await setup(row('AE')).call('s1')).toEqual(base('s1'));
    }
    process.env[PATIENT_MARKET_SIGNAL_VAR] = 'true';
    expect(await setup(row('AE')).call('s1')).toEqual({ ...base('s1'), market: 'AE' });
  });

  it('extension point: a bound resolver decides; a failing resolver never breaks the read (nothing stated)', async () => {
    const seen = jest.fn();
    expect(await setup(row('AE'), async (p) => { seen(p); return 'QA'; }).call('s1')).toEqual({ ...base('s1'), market: 'QA' });
    expect(seen).toHaveBeenCalledWith({ sub: 's1', market: 'AE' });
    expect(await setup(row('AE'), () => { throw new Error('boom'); }).call('s1')).toEqual(base('s1'));
    expect(await setup(row('AE'), () => undefined).call('s1')).toEqual(base('s1'));
  });

  it('the default resolver and asMarketCode are pure', () => {
    expect(asMarketCode(' eg ')).toBe('EG');
    expect(asMarketCode('EGY')).toBeUndefined();
    expect(defaultPatientIdentityMarket({ sub: 's', market: 'ae' }, {})).toBe('AE');
    expect(defaultPatientIdentityMarket({ sub: 's', market: 'ae' }, { [PATIENT_MARKET_SIGNAL_VAR]: 'false' })).toBeUndefined();
    expect([isPatientMarketSignalOff({}), isPatientMarketSignalOff({ [PATIENT_MARKET_SIGNAL_VAR]: ' OFF ' }), isPatientMarketSignalOff({ [PATIENT_MARKET_SIGNAL_VAR]: 'garbage' })]).toEqual([false, true, false]);
  });
});
