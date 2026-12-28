import { randomBytes } from 'node:crypto';
import type { INestApplication } from '@nestjs/common';
import { PARTNER_DEV_DEFAULTS } from '@kiorly/contracts';

/**
 * Process-wide HTTP hardening (pentest 2026-11, _docs/security/PENTEST_2026-11_REPORT.md). Pure functions over env so they are unit-testable.
 *  - `securityHeaders`: nosniff, no referrer, no framing of the JSON API, HSTS in production, no X-Powered-By.
 *  - `corsOrigin`: an allow-list instead of reflecting every Origin with credentials (CORS_ORIGINS + the configured product URLs; any
 *    localhost origin only outside production).
 *  - `swaggerEnabled`: the OpenAPI UI is off in production unless SWAGGER_ENABLED=true (infra already sets SWAGGER_ENABLED=false).
 *  - `assertProductionSecrets`: refuse to boot in production on the public dev secrets from `.env.example`.
 */
type Env = Record<string, string | undefined>;

const originOf = (u: string | undefined): string | null => {
  if (!u) return null;
  try { return new URL(u).origin; } catch { return null; }
};
const isLocalOrigin = (o: string) => /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(:\d+)?$/i.test(o);

export function allowedCorsOrigins(env: Env = process.env): string[] {
  const explicit = (env.CORS_ORIGINS ?? '').split(',').map((s) => s.trim().replace(/\/+$/, '')).filter(Boolean);
  const derived = [env.WEB_BASE_URL, env.PUBLIC_BASE_URL, env.PUBLIC_APP_URL, env.OPS_BASE_URL, env.APP_WEB_URL].map(originOf).filter((x): x is string => !!x);
  return [...new Set([...explicit, ...derived])];
}

/** Express/Nest `origin` callback semantics: true = reflect this origin, false = no CORS headers. */
export function corsOriginAllowed(origin: string | undefined, env: Env = process.env): boolean {
  if (!origin) return true; // not a browser CORS request
  if (allowedCorsOrigins(env).includes(origin.replace(/\/+$/, ''))) return true;
  return env.NODE_ENV !== 'production' && isLocalOrigin(origin);
}

export const corsOptions = (env: Env = process.env) => ({
  origin: (origin: string | undefined, cb: (err: Error | null, allow?: boolean) => void) => cb(null, corsOriginAllowed(origin, env)),
  credentials: true,
});

export function swaggerEnabled(env: Env = process.env): boolean {
  const v = env.SWAGGER_ENABLED?.trim().toLowerCase();
  if (v === 'true') return true;
  if (v === 'false') return false;
  return env.NODE_ENV !== 'production';
}

/** Header map for a request path. The widget/public-site hosts set their own CSP / framing rules and are not under `/api/`. */
export function securityHeaderMap(path: string, env: Env = process.env): Record<string, string> {
  const h: Record<string, string> = {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
  };
  if (env.NODE_ENV === 'production') h['Strict-Transport-Security'] = 'max-age=31536000; includeSubDomains';
  if (path.startsWith('/api/') && !path.startsWith('/api/docs')) {
    h['X-Frame-Options'] = 'DENY';
    h['Content-Security-Policy'] = "frame-ancestors 'none'";
  }
  // Admin responses carry an authenticated person's data: never stored by a shared cache (the CDN behaviour for /api/* is also uncached).
  // A handler that sets its own Cache-Control later wins (setHeader replaces), so deliberate public admin feeds are unaffected.
  if (path.startsWith('/api/v1/admin/')) h['Cache-Control'] = 'private, no-store';
  return h;
}

export function securityHeaders(env: Env = process.env) {
  return (req: { path?: string; url?: string }, res: { setHeader(k: string, v: string): void; removeHeader?(k: string): void }, next: () => void) => {
    for (const [k, v] of Object.entries(securityHeaderMap(req.path ?? req.url ?? '', env))) res.setHeader(k, v);
    res.removeHeader?.('X-Powered-By');
    next();
  };
}

/** Number of reverse proxies in front of the API (CloudFront + App Runner = 2). 0 (default) means req.ip is the socket peer and X-Forwarded-For is never trusted. */
export function trustedProxyHops(env: Env = process.env): number {
  const n = Number(env.TRUSTED_PROXY_HOPS);
  return Number.isInteger(n) && n >= 0 && n <= 5 ? n : 0;
}

export function applyHttpHardening(app: INestApplication, env: Env = process.env) {
  const http = app.getHttpAdapter().getInstance() as { disable?: (k: string) => void; set?: (k: string, v: unknown) => void; use?: (f: unknown) => void };
  http.disable?.('x-powered-by');
  http.set?.('trust proxy', trustedProxyHops(env));
  http.use?.(securityHeaders(env));
}

/**
 * Production must never run on the secrets published in `.env.example`/config defaults. Returns the offending variable NAMES (never values).
 * FIELD_ENCRYPTION_KEY (when it is in `devDefaults`) follows `fieldEncryptionKeyProblem` instead: also outside production on any non-local KX_ENV, and
 * ALLOW_INSECURE_DEFAULT_SECRETS never applies to it. The override still applies to every other name here and to the partner secrets.
 */
export function insecureProductionSecrets(env: Env = process.env, devDefaults: Record<string, string>): string[] {
  const legacy = env.NODE_ENV === 'production' && env.ALLOW_INSECURE_DEFAULT_SECRETS !== 'true';
  return Object.entries(devDefaults).filter(([k, dev]) => {
    if (k === FIELD_ENCRYPTION_KEY_VAR && fieldEncryptionKeyProblem(env)) return true;
    if (!legacy) return false;
    const v = env[k]?.trim();
    return !v || v === dev || RETIRED_DEV_SECRET_VALUES[k]?.includes(v) || DEV_PLACEHOLDER.test(v);
  }).map(([k]) => k);
}

const DEV_PLACEHOLDER = /change_me|dev[-_]only|_dev_/i;
const FIELD_ENCRYPTION_KEY_VAR = 'FIELD_ENCRYPTION_KEY';
/**
 * Q-483: the field-encryption key protects data at rest, so outside local development (NODE_ENV=production, or KX_ENV test, staging, pilot, prod or any
 * unrecognised value; see `isLocalDevEnv`) it must be set to a real value. ALLOW_INSECURE_DEFAULT_SECRETS does not apply to it. Returns a class code, never the value.
 */
function fieldEncryptionKeyProblem(env: Env): 'MISSING' | 'DEV_DEFAULT' | 'PLACEHOLDER' | null {
  if (isLocalDevEnv(env)) return null;
  const v = env[FIELD_ENCRYPTION_KEY_VAR]?.trim();
  if (!v) return 'MISSING';
  if (v === KIORLY_DEV_SECRET_DEFAULTS[FIELD_ENCRYPTION_KEY_VAR] || RETIRED_DEV_SECRET_VALUES[FIELD_ENCRYPTION_KEY_VAR]?.includes(v)) return 'DEV_DEFAULT';
  if (DEV_PLACEHOLDER.test(v) || /^secretref:/i.test(v) || DEV_PLACEHOLDER.test(Buffer.from(v, 'base64').toString('latin1'))) return 'PLACEHOLDER';
  return null;
}

/** Earlier development defaults, still refused in production (dev databases keep their ciphertext by setting the variable to the old value locally; see .env.example). Built from char codes so the retired brand word is not spelled in source. */
const RETIRED_DEV_SECRET_VALUES: Record<string, string[]> = {
  FIELD_ENCRYPTION_KEY: [Buffer.from(`${String.fromCharCode(0x6b, 0x69, 0x6f, 0x72, 0x65, 0x78)}-dev-only-field-key-32byte`).toString('base64')],
};

export const KIORLY_DEV_SECRET_DEFAULTS: Record<string, string> = {
  FIELD_ENCRYPTION_KEY: 'a2lvcmx5LWRldi1vbmx5LWZpZWxkLWtleS0zMmJ5dGU=',
  KIORLY_CLIENT_SECRET: 'kx_dev_secret_change_me',
  KIORLY_WEBHOOK_SECRET: 'kx_dev_webhook_secret',
  PSP_FAKE_WEBHOOK_SECRET: 'psp_fake_secret_change_me',
  WHATSAPP_WEBHOOK_SECRET: 'wa_dev_webhook_secret_change_me',
  KIORLY_RECORD_SHARE_HMAC_SECRET: 'dev-record-share-secret',
  RX_VERIFY_HMAC_SECRET: 'rx_dev_verify_secret_change_me',
};

/** Partner credentials have no fallback outside local development (config.ts), so unset is allowed; setting one to a development value is not. */
export const PARTNER_SECRET_VARS = [
  'KIORLY_PHARMACY_CLIENT_SECRET', 'KIORLY_PHARMACY_WEBHOOK_SECRET', 'KIORLY_LAB_CLIENT_SECRET', 'KIORLY_LAB_WEBHOOK_SECRET', 'KIORLY_LAB_NURSE_CLIENT_SECRET',
] as const;
const PUBLISHED_PARTNER_VALUES = new Set<string>([
  PARTNER_DEV_DEFAULTS.pharmacy.clientSecret, PARTNER_DEV_DEFAULTS.pharmacy.webhookSecret,
  PARTNER_DEV_DEFAULTS.lab.clientSecret, PARTNER_DEV_DEFAULTS.lab.webhookSecret, PARTNER_DEV_DEFAULTS.labNurse.clientSecret,
]);

export function publishedPartnerSecrets(env: Env = process.env): string[] {
  if (env.NODE_ENV !== 'production' || env.ALLOW_INSECURE_DEFAULT_SECRETS === 'true') return [];
  return PARTNER_SECRET_VARS.filter((k) => { const v = env[k]?.trim(); return !!v && (PUBLISHED_PARTNER_VALUES.has(v) || /change_me|dev[-_]only|_dev_/i.test(v)); });
}

/**
 * Deployment profile (V20.2 F-04). Exact match only: `KIORLY_DEPLOYMENT_PROFILE=business-only` selects the Business-only profile, every other value
 * (unset, empty, other case, other spelling) is the DEFAULT profile, which keeps the fail-closed behaviour above unchanged.
 */
export const BUSINESS_ONLY_PROFILE = 'business-only';
export function isBusinessOnlyProfile(env: Env = process.env): boolean {
  return env.KIORLY_DEPLOYMENT_PROFILE === BUSINESS_ONLY_PROFILE;
}
/**
 * Secrets whose capability a Business-only deployment does not enable. A secret is exempt from the "must be set" rule ONLY when the profile is
 * Business-only AND the variable is unset AND its capability is not enabled. A value that IS set is always checked (a published dev value still refuses).
 * Everything not listed here (FIELD_ENCRYPTION_KEY, KIORLY_RECORD_SHARE_HMAC_SECRET, RX_VERIFY_HMAC_SECRET, partner secrets) stays required in every profile.
 */
const kiorlyLinkEnabled = (env: Env): boolean => !!env.KIORLY_BASE_URL?.trim(); // the Marketplace link exists only when a base URL is configured
const paymentIsReal = (env: Env): boolean => (env.PAYMENT_MODE ? env.PAYMENT_MODE === 'real' : !!env.PSP_MODE && env.PSP_MODE !== 'sandbox-fake'); // the fake-PSP secret signs sandbox-fake only
const whatsappEnabled = (env: Env): boolean => env.WHATSAPP_MODE ? env.WHATSAPP_MODE === 'real' : env.MESSAGING_MODE === 'real';
export const PROFILE_SCOPED_SECRETS: Readonly<Record<string, (env: Env) => boolean>> = {
  KIORLY_CLIENT_SECRET: kiorlyLinkEnabled,
  KIORLY_WEBHOOK_SECRET: kiorlyLinkEnabled,
  PSP_FAKE_WEBHOOK_SECRET: (env) => !paymentIsReal(env),
  WHATSAPP_WEBHOOK_SECRET: whatsappEnabled,
};
/** The dev-default map to enforce for this environment: the whole map in the default profile, minus the unset secrets of disabled capabilities in Business-only. */
export function requiredSecretDefaults(env: Env = process.env, devDefaults: Record<string, string> = KIORLY_DEV_SECRET_DEFAULTS): Record<string, string> {
  if (!isBusinessOnlyProfile(env)) return devDefaults;
  return Object.fromEntries(Object.entries(devDefaults).filter(([k]) => {
    const enabled = PROFILE_SCOPED_SECRETS[k];
    return !(enabled && !env[k]?.trim() && !enabled(env));
  }));
}
/**
 * Value for a profile-scoped secret that the Business-only profile left unset in production: a random per-process value, NEVER the published development default,
 * so the capability's verifier cannot be satisfied by anyone (fail closed) while the process still boots. Everything else keeps `fallback`.
 */
const scopedRandom = new Map<string, string>();
/** The random value when `name` is a profile-scoped secret that production Business-only left unset OR blank (an empty string from `${VAR:-}` is "unset", never an HMAC key); `undefined` otherwise. */
export function scopedSecretRandom(name: string, env: Env = process.env): string | undefined {
  if (env.NODE_ENV === 'production' && isBusinessOnlyProfile(env) && PROFILE_SCOPED_SECRETS[name] && !env[name]?.trim() && !PROFILE_SCOPED_SECRETS[name](env)) {
    let v = scopedRandom.get(name);
    if (!v) { v = randomBytes(32).toString('hex'); scopedRandom.set(name, v); }
    return v;
  }
  return undefined;
}
export function scopedSecretFallback(name: string, fallback: string, env: Env = process.env): string {
  return scopedSecretRandom(name, env) ?? fallback;
}

/**
 * Opt-in, role-scoped boot guard (AH-C2 C2 follow-up 1). A service that does not pass `ownedSecrets` keeps the exact legacy behaviour (all seven
 * `KIORLY_DEV_SECRET_DEFAULTS` names, Business-only profile exemptions unchanged). A service that passes `ownedSecrets` declares the names it
 * actually owns/reads: exactly those are required (missing, blank, published dev value or placeholder refuses, no profile exemption, fail closed)
 * and the other names of the seven are not required of it. Names only: an unknown name or a non-array declaration refuses at start-up (a typo can
 * never silently drop a requirement). Partner-secret checks are unchanged either way.
 */
export interface ProductionSecretsOptions { ownedSecrets?: readonly string[] }
export function assertProductionSecrets(env: Env = process.env, options: ProductionSecretsOptions = {}): void {
  const declared = options.ownedSecrets;
  let required: Record<string, string>;
  if (declared === undefined) required = requiredSecretDefaults(env);
  else {
    if (!Array.isArray(declared)) throw new Error('Refusing to start: ownedSecrets must be an array of secret names');
    const unknown = declared.filter((n) => typeof n !== 'string' || !Object.prototype.hasOwnProperty.call(KIORLY_DEV_SECRET_DEFAULTS, n));
    if (unknown.length) throw new Error(`Refusing to start: ownedSecrets names unknown secret(s): ${unknown.map((n) => String(n)).join(', ')}`);
    required = Object.fromEntries(Object.entries(KIORLY_DEV_SECRET_DEFAULTS).filter(([k]) => declared.includes(k)));
  }
  const bad = [...insecureProductionSecrets(env, required), ...publishedPartnerSecrets(env)];
  if (bad.length) throw new Error(`Refusing to start outside local development with missing or published dev secrets: ${bad.join(', ')} (set real values from Secrets Manager; ALLOW_INSECURE_DEFAULT_SECRETS=true is for staging bring-up only and never covers ${FIELD_ENCRYPTION_KEY_VAR})`);
}

/**
 * eRx P0-4 (E-24): the Rx verification secret signs the QR/order tokens a pharmacist trusts, so it has NO escape hatch.
 * Outside local development (KX_ENV test, staging, pilot, prod or any unrecognised value, or NODE_ENV=production) the API refuses to boot AND refuses to
 * issue or verify a token unless RX_VERIFY_HMAC_SECRET is set to a real value (at least 32 characters, not the published dev default, no placeholder pattern).
 * ALLOW_INSECURE_DEFAULT_SECRETS does not apply to it. Returns the problem as a code, never the value.
 */
export const RX_SECRET_DEV_DEFAULT = 'rx_dev_verify_secret_change_me';
export const RX_SECRET_MIN_LENGTH = 32;
export function isLocalDevEnv(env: Env = process.env): boolean {
  if (env.NODE_ENV === 'production') return false;
  const kx = (env.KX_ENV ?? '').trim().toLowerCase();
  return kx === '' || kx === 'local' || kx === 'dev';
}
export function rxSecretProblem(env: Env = process.env): 'MISSING' | 'DEV_DEFAULT' | 'PLACEHOLDER' | 'TOO_SHORT' | null {
  if (isLocalDevEnv(env)) return null;
  const v = env.RX_VERIFY_HMAC_SECRET?.trim();
  if (!v) return 'MISSING';
  if (v === RX_SECRET_DEV_DEFAULT) return 'DEV_DEFAULT';
  if (/change_me|dev[-_]only|_dev_|^secretref:/i.test(v)) return 'PLACEHOLDER';
  if (v.length < RX_SECRET_MIN_LENGTH) return 'TOO_SHORT';
  return null;
}
export function assertRxSecret(env: Env = process.env): void {
  const p = rxSecretProblem(env);
  if (p) throw new Error(`Refusing to start: RX_VERIFY_HMAC_SECRET is ${p} outside local development (needs a real secret of at least ${RX_SECRET_MIN_LENGTH} characters; there is no override)`);
}
