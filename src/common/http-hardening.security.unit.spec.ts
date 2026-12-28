import { allowedCorsOrigins, assertProductionSecrets, corsOriginAllowed, insecureProductionSecrets, KIORLY_DEV_SECRET_DEFAULTS, securityHeaderMap, securityHeaders, PARTNER_SECRET_VARS, publishedPartnerSecrets, swaggerEnabled, trustedProxyHops, isBusinessOnlyProfile, requiredSecretDefaults, scopedSecretFallback } from './security';
import { providerEnv } from './providers/env';
import { randomBytes } from 'node:crypto';
import { PARTNER_DEV_DEFAULTS } from '@kiorly/contracts';

/** Pentest 2026-11 regression tests: CORS allow-list, security headers, swagger gating, published-dev-secret refusal, trusted proxy hops. */
describe('http hardening (security)', () => {
  const prod = { NODE_ENV: 'production', WEB_BASE_URL: 'https://kiorly.com', CORS_ORIGINS: 'https://ops.kiorly.com/' };
  it('CORS never reflects an arbitrary origin in production, nor in development', () => {
    expect(corsOriginAllowed('https://evil.example', prod)).toBe(false);
    expect(corsOriginAllowed('https://evil.example', { NODE_ENV: 'development' })).toBe(false);
    expect(corsOriginAllowed('null', prod)).toBe(false);
    expect(corsOriginAllowed('https://kiorly.com', prod)).toBe(true);
    expect(corsOriginAllowed('https://ops.kiorly.com', prod)).toBe(true);
    expect(corsOriginAllowed('https://kiorly.com.evil.example', prod)).toBe(false);
    expect(corsOriginAllowed(undefined, prod)).toBe(true);
  });
  it('localhost origins are allowed only outside production', () => {
    expect(corsOriginAllowed('http://localhost:5180', { NODE_ENV: 'development' })).toBe(true);
    expect(corsOriginAllowed('http://localhost:5180', prod)).toBe(false);
    expect(allowedCorsOrigins(prod)).toEqual(['https://ops.kiorly.com', 'https://kiorly.com']);
  });
  it('security headers on the API; frame denial excludes the docs UI; HSTS only in production', () => {
    const api = securityHeaderMap('/api/v1/bookings', prod);
    expect(api['X-Content-Type-Options']).toBe('nosniff');
    expect(api['X-Frame-Options']).toBe('DENY');
    expect(api['Content-Security-Policy']).toContain("frame-ancestors 'none'");
    expect(api['Strict-Transport-Security']).toContain('max-age=31536000');
    expect(securityHeaderMap('/api/v1/bookings', { NODE_ENV: 'development' })['Strict-Transport-Security']).toBeUndefined();
    expect(securityHeaderMap('/v1/embed/acme', prod)['X-Frame-Options']).toBeUndefined(); // the widget host sets its own framing rules
  });
  it('admin API responses are private and never stored by a shared cache; other paths are untouched', () => {
    expect(securityHeaderMap('/api/v1/admin/internal/me', prod)['Cache-Control']).toBe('private, no-store');
    expect(securityHeaderMap('/api/v1/bookings', prod)['Cache-Control']).toBeUndefined();
    expect(securityHeaderMap('/v1/embed/acme', prod)['Cache-Control']).toBeUndefined();
  });
  it('middleware sets headers and strips X-Powered-By', () => {
    const set: Record<string, string> = {}; const removed: string[] = []; let called = false;
    securityHeaders(prod)({ path: '/api/v1/x' }, { setHeader: (k, v) => { set[k] = v; }, removeHeader: (k) => removed.push(k) }, () => { called = true; });
    expect(called).toBe(true); expect(removed).toContain('X-Powered-By'); expect(set['Referrer-Policy']).toBe('no-referrer');
  });
  it('swagger is off in production unless explicitly enabled', () => {
    expect(swaggerEnabled({ NODE_ENV: 'production' })).toBe(false);
    expect(swaggerEnabled({ NODE_ENV: 'production', SWAGGER_ENABLED: 'false' })).toBe(false);
    expect(swaggerEnabled({ NODE_ENV: 'production', SWAGGER_ENABLED: 'true' })).toBe(true);
    expect(swaggerEnabled({ NODE_ENV: 'development' })).toBe(true);
    expect(swaggerEnabled({ NODE_ENV: 'development', SWAGGER_ENABLED: 'false' })).toBe(false);
  });
  it('production refuses to start on the published dev secrets, development is untouched', () => {
    const devEnv: Record<string, string> = { ...KIORLY_DEV_SECRET_DEFAULTS };
    expect(() => assertProductionSecrets({ NODE_ENV: 'production', ...devEnv })).toThrow(/FIELD_ENCRYPTION_KEY/);
    expect(() => assertProductionSecrets({ NODE_ENV: 'production' })).toThrow(/KIORLY_WEBHOOK_SECRET/); // unset == falls back to the dev default
    expect(() => assertProductionSecrets({ NODE_ENV: 'development' })).not.toThrow();
    const strong = Object.fromEntries(Object.keys(devEnv).map((k) => [k, `prod-${k}-${'x'.repeat(40)}`]));
    expect(insecureProductionSecrets({ NODE_ENV: 'production', ...strong }, devEnv)).toEqual([]);
    expect(insecureProductionSecrets({ NODE_ENV: 'production', ALLOW_INSECURE_DEFAULT_SECRETS: 'true' }, devEnv)).toEqual(['FIELD_ENCRYPTION_KEY']); // Q-483: the override never covers the field key
    expect(() => assertProductionSecrets({ NODE_ENV: 'production', ...devEnv })).not.toThrow(/kx_dev_secret_change_me/); // names, never values
  });
  it('partner secrets: unset is allowed in production, a published or placeholder value is not', () => {
    const strong = Object.fromEntries(Object.keys(KIORLY_DEV_SECRET_DEFAULTS).map((k) => [k, `prod-${k}-${'x'.repeat(40)}`]));
    const base = { NODE_ENV: 'production', ...strong };
    expect(() => assertProductionSecrets(base)).not.toThrow();
    const published = [PARTNER_DEV_DEFAULTS.pharmacy.clientSecret, PARTNER_DEV_DEFAULTS.pharmacy.webhookSecret, PARTNER_DEV_DEFAULTS.lab.clientSecret, PARTNER_DEV_DEFAULTS.lab.webhookSecret, PARTNER_DEV_DEFAULTS.labNurse.clientSecret];
    for (const name of PARTNER_SECRET_VARS) {
      for (const value of [...published, 'anything_change_me']) expect(() => assertProductionSecrets({ ...base, [name]: value })).toThrow(name);
      expect(() => assertProductionSecrets({ ...base, [name]: 'x'.repeat(40) })).not.toThrow();
      expect(publishedPartnerSecrets({ ...base, ALLOW_INSECURE_DEFAULT_SECRETS: 'true', [name]: published[0] })).toEqual([]);
    }
  });
  it('partner secrets fall back to development values in local development only', () => {
    const save = { ...process.env };
    try {
      for (const k of PARTNER_SECRET_VARS) delete process.env[k];
      const secrets = () => { const c = cfg(); return [c.pharmacyClientSecret, c.pharmacyWebhookSecret, c.labClientSecret, c.labWebhookSecret, c.labNurseClientSecret]; };
      process.env.NODE_ENV = 'test'; delete process.env.KX_ENV;
      expect(secrets().every(Boolean)).toBe(true);
      process.env.NODE_ENV = 'production';
      expect(secrets()).toEqual(['', '', '', '', '']);
      process.env.NODE_ENV = 'test'; process.env.KX_ENV = 'test';
      expect(secrets()).toEqual(['', '', '', '', '']);
    } finally { process.env = save; }
  });
  it('trusted proxy hops default to 0 and ignore garbage', () => {
    expect(trustedProxyHops({})).toBe(0);
    expect(trustedProxyHops({ TRUSTED_PROXY_HOPS: '2' })).toBe(2);
    expect(trustedProxyHops({ TRUSTED_PROXY_HOPS: '-1' })).toBe(0);
    expect(trustedProxyHops({ TRUSTED_PROXY_HOPS: '99' })).toBe(0);
    expect(trustedProxyHops({ TRUSTED_PROXY_HOPS: 'x' })).toBe(0);
  });
});

import { cfg } from './config';
describe('sandbox payments gate (security)', () => {
  const save = { ...process.env };
  afterEach(() => { process.env = { ...save }; });
  it('the unauthenticated sandbox checkout is unavailable in production unless SANDBOX_PAYMENTS_ALLOWED=true', () => {
    process.env.NODE_ENV = 'production'; delete process.env.SANDBOX_PAYMENTS_ALLOWED; delete process.env.PAYMENT_MODE; delete process.env.PSP_MODE;
    expect(cfg().sandboxPaymentsAllowed).toBe(false);
    process.env.SANDBOX_PAYMENTS_ALLOWED = 'true';
    expect(cfg().sandboxPaymentsAllowed).toBe(true);
    process.env.NODE_ENV = 'development'; delete process.env.SANDBOX_PAYMENTS_ALLOWED;
    expect(cfg().sandboxPaymentsAllowed).toBe(true);
  });
});

describe('V20.2 F-04 profile-scoped production secrets (W163)', () => {
  const strongAll = Object.fromEntries(Object.keys(KIORLY_DEV_SECRET_DEFAULTS).map((k) => [k, `prod-${k}-${'x'.repeat(40)}`]));
  const scoped = ['KIORLY_CLIENT_SECRET', 'KIORLY_WEBHOOK_SECRET', 'PSP_FAKE_WEBHOOK_SECRET', 'WHATSAPP_WEBHOOK_SECRET'];
  const alwaysRequired = ['FIELD_ENCRYPTION_KEY', 'KIORLY_RECORD_SHARE_HMAC_SECRET', 'RX_VERIFY_HMAC_SECRET'];
  const businessBase: Record<string, string> = { NODE_ENV: 'production', KIORLY_DEPLOYMENT_PROFILE: 'business-only', PAYMENT_MODE: 'real', ...Object.fromEntries(alwaysRequired.map((k) => [k, `prod-${k}-${'x'.repeat(40)}`])) };

  it('NEGATIVE: the default profile still refuses to boot without every one of the four secrets', () => {
    for (const name of scoped) {
      const env = { NODE_ENV: 'production', ...strongAll }; delete (env as Record<string, string>)[name];
      expect(() => assertProductionSecrets(env)).toThrow(name);
    }
    expect(() => assertProductionSecrets({ NODE_ENV: 'production', ...Object.fromEntries(alwaysRequired.map((k) => [k, 'x'.repeat(40)])) })).toThrow(/KIORLY_CLIENT_SECRET.*KIORLY_WEBHOOK_SECRET|PSP_FAKE_WEBHOOK_SECRET/);
  });
  it('NEGATIVE: anything but the exact profile value is the default profile (case, spacing, spelling, empty)', () => {
    for (const v of ['', 'Business-Only', 'business_only', ' business-only', 'business-only ', 'business', 'default', 'true']) {
      expect(isBusinessOnlyProfile({ KIORLY_DEPLOYMENT_PROFILE: v })).toBe(false);
      expect(() => assertProductionSecrets({ ...businessBase, KIORLY_DEPLOYMENT_PROFILE: v })).toThrow(/KIORLY_CLIENT_SECRET/);
    }
  });
  it('Business-only: unset secrets of capabilities that are not enabled no longer block the boot', () => {
    expect(requiredSecretDefaults(businessBase)).toEqual(Object.fromEntries(Object.entries(KIORLY_DEV_SECRET_DEFAULTS).filter(([k]) => alwaysRequired.includes(k))));
    expect(() => assertProductionSecrets(businessBase)).not.toThrow();
  });
  it('NEGATIVE: Business-only still refuses when an always-required secret is missing or published', () => {
    for (const name of alwaysRequired) {
      const missing = { ...businessBase }; delete missing[name];
      expect(() => assertProductionSecrets(missing)).toThrow(name);
      expect(() => assertProductionSecrets({ ...businessBase, [name]: KIORLY_DEV_SECRET_DEFAULTS[name] })).toThrow(name);
    }
  });
  it('NEGATIVE: Business-only refuses a scoped secret that is SET to a published dev value (set means checked)', () => {
    for (const name of scoped) expect(() => assertProductionSecrets({ ...businessBase, [name]: KIORLY_DEV_SECRET_DEFAULTS[name] })).toThrow(name);
    for (const name of scoped) expect(() => assertProductionSecrets({ ...businessBase, [name]: 'strong-' + 'x'.repeat(40) })).not.toThrow();
  });
  it('NEGATIVE: Business-only requires the secret again as soon as its capability is enabled', () => {
    expect(() => assertProductionSecrets({ ...businessBase, KIORLY_BASE_URL: 'https://link.example.test' })).toThrow(/KIORLY_CLIENT_SECRET.*KIORLY_WEBHOOK_SECRET/);
    expect(() => assertProductionSecrets({ ...businessBase, WHATSAPP_MODE: 'real' })).toThrow(/WHATSAPP_WEBHOOK_SECRET/);
    expect(() => assertProductionSecrets({ ...businessBase, PAYMENT_MODE: 'mock' })).toThrow(/PSP_FAKE_WEBHOOK_SECRET/);
    expect(() => assertProductionSecrets({ ...businessBase, PAYMENT_MODE: '', PSP_MODE: 'sandbox-fake' })).toThrow(/PSP_FAKE_WEBHOOK_SECRET/);
  });
  it('fail closed: a scoped secret set to an EMPTY or blank value is treated as unset, so it resolves to a random value and never to an empty HMAC key (W250 review)', () => {
    const save = { ...process.env };
    try {
      Object.assign(process.env, businessBase);
      for (const blank of ['', ' ', '\t ']) {
        for (const k of scoped) process.env[k] = blank; // compose `${VAR:-}` style: set, but empty
        expect(() => assertProductionSecrets({ ...process.env })).not.toThrow(); // exempt as unset, same as the unset case
        const c = cfg();
        for (const [name, field] of [['KIORLY_CLIENT_SECRET', c.kiorlyClientSecret], ['KIORLY_WEBHOOK_SECRET', c.kiorlyWebhookSecret], ['PSP_FAKE_WEBHOOK_SECRET', c.pspFakeSecret], ['WHATSAPP_WEBHOOK_SECRET', c.whatsappWebhookSecret]] as const) {
          expect(field.trim()).not.toBe('');
          expect(field).toMatch(/^[0-9a-f]{64}$/);
          expect(field).not.toBe(KIORLY_DEV_SECRET_DEFAULTS[name]);
        }
        expect(providerEnv('WHATSAPP').webhookSecret).toMatch(/^[0-9a-f]{64}$/);
      }
      process.env.KIORLY_WEBHOOK_SECRET = 'strong-' + 'x'.repeat(40); // a real value is used as is
      expect(cfg().kiorlyWebhookSecret).toBe(process.env.KIORLY_WEBHOOK_SECRET);
      process.env.NODE_ENV = 'development'; process.env.KIORLY_WEBHOOK_SECRET = ''; // outside production nothing changes (empty stays empty)
      expect(cfg().kiorlyWebhookSecret).toBe('');
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in save)) delete process.env[k];
      Object.assign(process.env, save);
    }
  });
  it('fail closed: an unset scoped secret never falls back to the published value in production Business-only; default profile and development are unchanged', () => {
    const save = { ...process.env };
    try {
      Object.assign(process.env, businessBase);
      for (const k of scoped) delete process.env[k];
      const c = cfg();
      for (const [name, field] of [['KIORLY_CLIENT_SECRET', c.kiorlyClientSecret], ['KIORLY_WEBHOOK_SECRET', c.kiorlyWebhookSecret], ['PSP_FAKE_WEBHOOK_SECRET', c.pspFakeSecret], ['WHATSAPP_WEBHOOK_SECRET', c.whatsappWebhookSecret]] as const) {
        expect(field).not.toBe(KIORLY_DEV_SECRET_DEFAULTS[name]);
        expect(field).toMatch(/^[0-9a-f]{64}$/);
        expect(field).toBe(scopedSecretFallback(name, 'x', process.env)); // stable within the process
      }
      expect(providerEnv('WHATSAPP').webhookSecret).not.toBe(KIORLY_DEV_SECRET_DEFAULTS.WHATSAPP_WEBHOOK_SECRET);
      process.env.KIORLY_DEPLOYMENT_PROFILE = 'default'; // default profile: the old fallback is untouched (boot refuses before it could matter)
      expect(cfg().kiorlyWebhookSecret).toBe(KIORLY_DEV_SECRET_DEFAULTS.KIORLY_WEBHOOK_SECRET);
      process.env.NODE_ENV = 'development'; process.env.KIORLY_DEPLOYMENT_PROFILE = 'business-only';
      expect(cfg().kiorlyWebhookSecret).toBe(KIORLY_DEV_SECRET_DEFAULTS.KIORLY_WEBHOOK_SECRET);
    } finally {
      for (const k of Object.keys(process.env)) if (!(k in save)) delete process.env[k];
      Object.assign(process.env, save);
    }
  });
});

describe('C2 role-scoped production secrets (opt-in `ownedSecrets`)', () => {
  const all = Object.keys(KIORLY_DEV_SECRET_DEFAULTS);
  const strong = (k: string) => `prod-${k}-${'x'.repeat(40)}`;
  const strongAll = Object.fromEntries(all.map((k) => [k, strong(k)]));
  const prodWith = (names: string[]): Record<string, string> => ({ NODE_ENV: 'production', ...Object.fromEntries(names.map((k) => [k, strong(k)])) });
  const owned = ['FIELD_ENCRYPTION_KEY', 'KIORLY_RECORD_SHARE_HMAC_SECRET'];

  it('default unchanged: no options and `{}` keep all seven required', () => {
    for (const name of all) {
      const env = { ...strongAll }; delete (env as Record<string, string>)[name];
      const e = { NODE_ENV: 'production', ...env };
      expect(() => assertProductionSecrets(e)).toThrow(name);
      expect(() => assertProductionSecrets(e, {})).toThrow(name);
      expect(() => assertProductionSecrets(e, { ownedSecrets: undefined })).toThrow(name);
    }
    expect(() => assertProductionSecrets({ NODE_ENV: 'production', ...strongAll }, {})).not.toThrow();
  });
  it('scoped list is enforced: a declared secret that is missing, blank or a published dev value fails closed', () => {
    expect(() => assertProductionSecrets(prodWith(owned), { ownedSecrets: owned })).not.toThrow();
    for (const name of owned) {
      const missing = prodWith(owned); delete missing[name];
      expect(() => assertProductionSecrets(missing, { ownedSecrets: owned })).toThrow(name);
      expect(() => assertProductionSecrets({ ...prodWith(owned), [name]: '  ' }, { ownedSecrets: owned })).toThrow(name);
      expect(() => assertProductionSecrets({ ...prodWith(owned), [name]: KIORLY_DEV_SECRET_DEFAULTS[name] }, { ownedSecrets: owned })).toThrow(name);
      expect(() => assertProductionSecrets({ ...prodWith(owned), [name]: 'x_change_me_x' }, { ownedSecrets: owned })).toThrow(name);
    }
  });
  it('undeclared foreign secrets are not required when unset, while the default still refuses the same env', () => {
    const foreign = all.filter((k) => !owned.includes(k));
    expect(foreign.length).toBe(5);
    expect(() => assertProductionSecrets(prodWith(owned))).toThrow(); // sanity: same env refused by default
    expect(() => assertProductionSecrets(prodWith(owned), { ownedSecrets: owned })).not.toThrow();
  });
  it('a declared secret is required even in the Business-only profile (declared means required, no profile exemption)', () => {
    const env = { ...prodWith(['FIELD_ENCRYPTION_KEY']), KIORLY_DEPLOYMENT_PROFILE: 'business-only', PAYMENT_MODE: 'real' };
    expect(() => assertProductionSecrets(env, { ownedSecrets: ['FIELD_ENCRYPTION_KEY', 'KIORLY_CLIENT_SECRET'] })).toThrow(/KIORLY_CLIENT_SECRET/);
  });
  it('non-production behaves as before; the staging override still covers the other owned secrets but never the field-encryption key (Q-483)', () => {
    expect(() => assertProductionSecrets({ NODE_ENV: 'development' }, { ownedSecrets: owned })).not.toThrow();
    expect(() => assertProductionSecrets({ NODE_ENV: 'production', ALLOW_INSECURE_DEFAULT_SECRETS: 'true' }, { ownedSecrets: owned })).toThrow(/FIELD_ENCRYPTION_KEY/);
    expect(() => assertProductionSecrets({ NODE_ENV: 'production', ALLOW_INSECURE_DEFAULT_SECRETS: 'true', FIELD_ENCRYPTION_KEY: strong('FIELD_ENCRYPTION_KEY') }, { ownedSecrets: owned })).not.toThrow();
  });
  it('an empty list means the service owns none of the seven, still checks partner secrets', () => {
    expect(() => assertProductionSecrets({ NODE_ENV: 'production' }, { ownedSecrets: [] })).not.toThrow();
    expect(() => assertProductionSecrets({ NODE_ENV: 'production', KIORLY_LAB_CLIENT_SECRET: PARTNER_DEV_DEFAULTS.lab.clientSecret }, { ownedSecrets: [] })).toThrow(/KIORLY_LAB_CLIENT_SECRET/);
  });
  it('fail closed on a bad declaration: unknown name or non-array refuses (names only), never silently drops a requirement', () => {
    expect(() => assertProductionSecrets(prodWith(owned), { ownedSecrets: [...owned, 'NOT_A_KNOWN_SECRET'] })).toThrow(/NOT_A_KNOWN_SECRET/);
    expect(() => assertProductionSecrets(prodWith(owned), { ownedSecrets: 'FIELD_ENCRYPTION_KEY' as unknown as string[] })).toThrow(/ownedSecrets/);
    expect(() => assertProductionSecrets({ NODE_ENV: 'development' }, { ownedSecrets: ['NOT_A_KNOWN_SECRET'] })).toThrow(/NOT_A_KNOWN_SECRET/);
  });
  it('error messages carry names only, never a secret value', () => {
    const leaky = 'SUPER-SECRET-VALUE-change_me-12345';
    const env = { ...prodWith(owned), FIELD_ENCRYPTION_KEY: leaky, KIORLY_RECORD_SHARE_HMAC_SECRET: KIORLY_DEV_SECRET_DEFAULTS.KIORLY_RECORD_SHARE_HMAC_SECRET };
    let msg = '';
    try { assertProductionSecrets(env, { ownedSecrets: owned }); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain('FIELD_ENCRYPTION_KEY');
    expect(msg).not.toContain(leaky);
    for (const v of Object.values(KIORLY_DEV_SECRET_DEFAULTS)) expect(msg).not.toContain(v);
  });
});

describe('Q-483 field-encryption key: fails closed outside local development, no insecure-defaults override', () => {
  const KEY = 'FIELD_ENCRYPTION_KEY';
  const others = Object.keys(KIORLY_DEV_SECRET_DEFAULTS).filter((k) => k !== KEY);
  const strongOthers = Object.fromEntries(others.map((k) => [k, `prod-${k}-${randomBytes(24).toString('hex')}`]));
  const realKey = () => randomBytes(32).toString('base64');
  const tag = () => randomBytes(4).toString('hex');
  /** Class label -> value (generated per run; the built-in default is referenced, never spelled). */
  const badKeys: Array<[string, string | undefined]> = [
    ['missing', undefined],
    ['blank', '  '],
    ['built-in default', KIORLY_DEV_SECRET_DEFAULTS[KEY]],
    ['change_me placeholder', `${tag()}_change_me`],
    ['dev-only placeholder', `dev-only-${tag()}`],
    ['unresolved secret reference', `secretref:${tag()}`],
    ['base64 of a dev-only marker', Buffer.from(`dev-only-${tag()}-field-key`).toString('base64')],
  ];
  const nonLocal = ['test', 'staging', 'pilot', 'prod', 'production', 'TEST', ' Staging ', 'unrecognised-env'];
  const contexts: Array<[string, Record<string, string>]> = [
    ['NODE_ENV=production', { NODE_ENV: 'production', ...strongOthers }],
    ['NODE_ENV=production with the override', { NODE_ENV: 'production', ALLOW_INSECURE_DEFAULT_SECRETS: 'true' }],
    ['NODE_ENV=production Business-only with the override', { NODE_ENV: 'production', KIORLY_DEPLOYMENT_PROFILE: 'business-only', PAYMENT_MODE: 'real', ALLOW_INSECURE_DEFAULT_SECRETS: 'true' }],
    ...nonLocal.map((kx): [string, Record<string, string>] => [`KX_ENV=${JSON.stringify(kx)}`, { NODE_ENV: 'development', KX_ENV: kx }]),
    ...nonLocal.map((kx): [string, Record<string, string>] => [`KX_ENV=${JSON.stringify(kx)} with the override`, { NODE_ENV: 'test', KX_ENV: kx, ALLOW_INSECURE_DEFAULT_SECRETS: 'true' }]),
  ];
  const withKey = (base: Record<string, string>, v: string | undefined): Record<string, string> => {
    const e = { ...base };
    if (v === undefined) delete e[KEY]; else e[KEY] = v;
    return e;
  };

  it.each(contexts)('%s: a missing, blank, default or placeholder key refuses to start', (_label, base) => {
    for (const [cls, v] of badKeys) {
      expect([cls, insecureProductionSecrets(withKey(base, v), KIORLY_DEV_SECRET_DEFAULTS).includes(KEY)]).toEqual([cls, true]);
      expect(() => assertProductionSecrets(withKey(base, v))).toThrow(/FIELD_ENCRYPTION_KEY/);
    }
  });
  it.each(contexts)('%s: a real (random) key is accepted', (_label, base) => {
    expect(() => assertProductionSecrets(withKey(base, realKey()))).not.toThrow();
  });
  it('a service that declares it owns the key gets the same check under a non-local KX_ENV and under the override', () => {
    const bases: Record<string, string>[] = [{ NODE_ENV: 'development', KX_ENV: 'staging' }, { NODE_ENV: 'production', ALLOW_INSECURE_DEFAULT_SECRETS: 'true' }];
    for (const base of bases) {
      for (const [, v] of badKeys) expect(() => assertProductionSecrets(withKey(base, v), { ownedSecrets: [KEY] })).toThrow(/FIELD_ENCRYPTION_KEY/);
      expect(() => assertProductionSecrets(withKey(base, realKey()), { ownedSecrets: [KEY] })).not.toThrow();
    }
  });
  it('the override still covers the other dev-only secrets (and partner secrets), only the field-encryption key is excluded from it', () => {
    const env = { NODE_ENV: 'production', ALLOW_INSECURE_DEFAULT_SECRETS: 'true', ...KIORLY_DEV_SECRET_DEFAULTS, KIORLY_LAB_CLIENT_SECRET: PARTNER_DEV_DEFAULTS.lab.clientSecret };
    expect(insecureProductionSecrets(env, KIORLY_DEV_SECRET_DEFAULTS)).toEqual([KEY]);
    let msg = '';
    try { assertProductionSecrets(env); } catch (e) { msg = (e as Error).message; }
    expect(msg).toContain(KEY);
    for (const name of [...others, 'KIORLY_LAB_CLIENT_SECRET']) expect(msg).not.toContain(name);
    expect(() => assertProductionSecrets({ ...env, [KEY]: realKey() })).not.toThrow();
  });
  it('local development is unchanged: NODE_ENV other than production with KX_ENV unset, empty, local or dev accepts every key class', () => {
    const local: Record<string, string>[] = [{ NODE_ENV: 'development' }, { NODE_ENV: 'test' }, { NODE_ENV: 'development', KX_ENV: '' }, { NODE_ENV: 'development', KX_ENV: 'local' }, { NODE_ENV: 'test', KX_ENV: 'dev' }, { NODE_ENV: 'development', KX_ENV: ' Local ' }];
    for (const base of local) for (const [, v] of badKeys) expect(() => assertProductionSecrets(withKey(base, v))).not.toThrow();
  });
  it('the refusal names the setting only, never the value', () => {
    for (const v of [`${tag()}-${tag()}_change_me`, KIORLY_DEV_SECRET_DEFAULTS[KEY]]) {
      let msg = '';
      try { assertProductionSecrets({ NODE_ENV: 'development', KX_ENV: 'pilot', [KEY]: v }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toContain(KEY);
      expect(msg).not.toContain(v);
    }
  });
});
