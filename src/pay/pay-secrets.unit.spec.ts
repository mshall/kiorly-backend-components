import { secretStore } from '@kiorly/engines';
import { __resetPaySecrets, isPayRef, loadPaySecrets, payRefFor, payRefProblem, paySecretEnv, paySecretResolver, paySecretsReady } from './pay-secrets';

/** Scenario J (J-OPEN-2) / G15: payment secrets through the shared secret store. Local store only (no cloud, no network). */
describe('pay secrets on the engines secret store', () => {
  const BOUND = { SECRET_STORE: 'local', SECRET_ENVIRONMENT: 'test', SECRET_PRODUCTION_CLASS: 'false' } as NodeJS.ProcessEnv;
  afterEach(() => __resetPaySecrets());

  it('a payment reference must name its store: bare paths and cloud-pinned references are refused', () => {
    expect(payRefProblem('/kiorex/test/paymob-secret-key')).toBe('BARE_PATH');
    expect(payRefProblem('aws-sm:/kiorex/test/paymob-secret-key')).toBe('CLOUD_PINNED');
    expect(payRefProblem('huawei-csms:/kiorex/test/paymob-secret-key')).toBe('CLOUD_PINNED');
    expect(isPayRef('secret:/kiorex/test/paymob-secret-key')).toBe(true);
    expect(isPayRef('env:PAYMOB_SECRET_KEY')).toBe(true);
    expect(payRefFor({ purpose: 'paymob-secret-key', env: 'PAYMOB_SECRET_KEY' }, 'sandbox', BOUND)).toBe('secret:/kiorex/test/paymob-secret-key');
    expect(payRefFor({ purpose: 'paymob-secret-key', env: 'PAYMOB_SECRET_KEY' }, 'sandbox', {})).toBe('env:PAYMOB_SECRET_KEY'); // nothing bound: explicit env route, never an implied AWS
  });

  it('without a bound store a secret: reference fails NO_STORE (it never reaches a cloud by default)', async () => {
    const r = paySecretResolver({} as NodeJS.ProcessEnv);
    expect((await r.describe('secret:/kiorex/test/paymob-secret-key')).state).toBe('NO_STORE');
  });

  it('a bound store resolves the catalogue, gates readiness per PSP, and keeps the previous webhook secret during a rotation', async () => {
    const seed = { '/kiorex/test/paymob-secret-key': 'egy_sk_test_fixture', '/kiorex/test/paymob-public-key': 'egy_pk_test_fixture', '/kiorex/test/paymob-hmac-secret': 'hmac-v1', '/kiorex/test/paymob-integration-ids': '11', '/kiorex/test/payment-fingerprint-pepper': 'pepper-fixture', '/kiorex/test/pay-link-secret': 'l'.repeat(40) };
    const r = paySecretResolver(BOUND, { transport: (async () => ({ status: 500, headers: {}, body: '' })) as never, localSeed: seed });
    const rep = await loadPaySecrets(['paymob'], { env: BOUND, resolver: r });
    expect(rep.ok).toBe(true);
    expect(paySecretsReady('paymob', BOUND)).toBe(true);
    expect(paySecretEnv().PAYMOB_HMAC_SECRET).toBe('hmac-v1');
    const missing = await loadPaySecrets(['fawry'], { env: BOUND, resolver: r });
    expect(missing.ok).toBe(false); expect(missing.failures.map((f) => f.state)).toContain('MISSING');
    expect(paySecretsReady('fawry', BOUND)).toBe(false); // fail closed: the fawry adapter becomes Unconfigured
    await expect(loadPaySecrets(['fawry'], { env: BOUND, resolver: r, strict: true })).rejects.toThrow(/NEEDS_HUMAN/);
    expect(JSON.stringify(missing)).not.toContain('egy_sk_test_fixture'); // reports carry references and states, never values
  });

  it('rotation: the store exposes the previous version, both verify during the window', async () => {
    const store = { kind: 'local' as const, async get() { return { value: 'hmac-v2', versionId: 'v2' }; }, async getPrevious() { return { value: 'hmac-v1', versionId: 'v1' }; } };
    const r = new secretStore.SecretResolver([store as never], { bound: 'local', productionClass: false, environment: 'test' });
    await loadPaySecrets(['bank_ipn'], { env: BOUND, resolver: r });
    expect(paySecretEnv().BANK_IPN_WEBHOOK_SECRET).toBe('hmac-v2');
    expect(paySecretEnv({ previousVersion: true }).BANK_IPN_WEBHOOK_SECRET).toBe('hmac-v1');
  });
});

describe('production-class environments need a bound store (WS4 note)', () => {
  it('pilot and prod without SECRET_STORE are not ready; test keeps the explicit env route', async () => {
    const { paySecretsReady, secretStoreStatus } = await import('./pay-secrets');
    expect(paySecretsReady('paymob', { SECRET_ENVIRONMENT: 'prod' } as NodeJS.ProcessEnv)).toBe(false);
    expect(paySecretsReady('paymob', { SECRET_ENVIRONMENT: 'pilot' } as NodeJS.ProcessEnv)).toBe(false);
    expect(paySecretsReady('paymob', { SECRET_ENVIRONMENT: 'test' } as NodeJS.ProcessEnv)).toBe(true);
    expect(paySecretsReady('paymob', { NODE_ENV: 'production' } as NodeJS.ProcessEnv)).toBe(false); // a production build that does not name its environment is production-class
    expect(paySecretsReady('paymob', { NODE_ENV: 'production', SECRET_ENVIRONMENT: 'test' } as NodeJS.ProcessEnv)).toBe(true);
    expect(secretStoreStatus({ SECRET_ENVIRONMENT: 'prod' } as NodeJS.ProcessEnv).state).toBe('NO_STORE_BOUND_REAL_MODE_REFUSED');
  });
});
