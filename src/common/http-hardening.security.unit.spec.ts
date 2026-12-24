import { allowedCorsOrigins, assertProductionSecrets, corsOriginAllowed, insecureProductionSecrets, KIORLY_DEV_SECRET_DEFAULTS, securityHeaderMap, securityHeaders, PARTNER_SECRET_VARS, publishedPartnerSecrets, swaggerEnabled, trustedProxyHops, isBusinessOnlyProfile, requiredSecretDefaults, scopedSecretFallback } from './security';
import { providerEnv } from './providers/env';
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
    expect(insecureProductionSecrets({ NODE_ENV: 'production', ALLOW_INSECURE_DEFAULT_SECRETS: 'true' }, devEnv)).toEqual([]);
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
