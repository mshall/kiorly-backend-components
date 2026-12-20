import { providerHost, secretStore } from '@kiorly/engines';

/**
 * Secret REFERENCES. Channel configuration never holds a secret value: only a reference such as
 *   aws-sm:/kiorex/prod/stripe-secret-key            AWS Secrets Manager (secret id = the path; optional `#jsonKey` picks a key of a JSON secret)
 *   huawei-csms:/kiorex/prod/stripe-secret-key       Huawei Cloud CSMS (secret name = the path with `/` replaced by `-`; `#jsonKey` likewise)
 *   env:STRIPE_SECRET_KEY                            an environment variable the platform injected (ECS / CCE secret injection; also the local-dev route)
 *   secret:/kiorex/prod/stripe-secret-key            the store this DEPLOYMENT binds (SECRET_STORE = aws-sm | huawei-csms), same grammar as @kiorly/engines secretStore
 *   /kiorex/prod/stripe-secret-key                   a bare path is REFUSED (scenario J, J-OPEN-1, 3 Dec 2026): the store must be named, never an implied AWS
 * Path convention `/{product}/{env}/{purpose}` (same as pay/psp-config.ts `secretRef`). The resolver is injected with backends, so tests use fakes and nothing here calls a real
 * vendor on its own. Values are returned to the caller that asked and never logged: `describeRef` / `redact` are what status pages and logs use.
 */
export type SecretStore = 'aws-sm' | 'huawei-csms' | 'env';
export interface ParsedSecretRef { store: SecretStore; path: string; jsonKey?: string; raw: string }

const PATH = /^\/[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,63}\/[a-z0-9][a-z0-9_-]{0,127}$/i;
const ENV = /^[A-Z][A-Z0-9_]{1,127}$/;
const KEY = /^[A-Za-z0-9_.-]{1,64}$/;

/** The store `secret:` references go to, from deployment configuration only (SECRET_STORE). Undefined = none bound: a `secret:` reference then has no backend (fail closed). */
export const boundSecretStore = (env: Record<string, string | undefined> = process.env): Exclude<SecretStore, 'env'> | undefined => (env.SECRET_STORE === 'aws-sm' || env.SECRET_STORE === 'huawei-csms' ? env.SECRET_STORE : undefined);

export function parseSecretRef(raw: unknown, env: Record<string, string | undefined> = process.env): ParsedSecretRef | null {
  if (typeof raw !== 'string' || raw.length > 300) return null;
  const hash = raw.indexOf('#'); const body = hash < 0 ? raw : raw.slice(0, hash); const jsonKey = hash < 0 ? undefined : raw.slice(hash + 1);
  if (jsonKey !== undefined && !KEY.test(jsonKey)) return null;
  const neutral = /^secret:(.+)$/.exec(body);
  if (neutral) { const bound = boundSecretStore(env); return PATH.test(neutral[1]) ? { store: bound ?? ('unbound' as SecretStore), path: neutral[1], ...(jsonKey ? { jsonKey } : {}), raw } : null; }
  const m = /^(aws-sm|huawei-csms|env):(.+)$/.exec(body);
  if (m) {
    const store = m[1] as SecretStore; const rest = m[2];
    if (store === 'env') return ENV.test(rest) && jsonKey === undefined ? { store, path: rest, raw } : null;
    return PATH.test(rest) ? { store, path: rest, ...(jsonKey ? { jsonKey } : {}), raw } : null;
  }
  return null; // a bare path names no store: refused
}
export const isSecretRef = (v: unknown): boolean => parseSecretRef(v) !== null;

/** Heuristic for "this looks like a credential value, not a reference": vendor key prefixes and long opaque tokens. Used to refuse inline secrets (names only in the error). */
export function looksLikeSecretValue(v: string): boolean {
  if (parseSecretRef(v)) return false;
  return /^(sk|rk|pk)_(test|live)_/.test(v) || /^whsec_/.test(v) || /^egy_(sk|pk)_/.test(v) || /^(AKIA|ASIA)[A-Z0-9]{12,}/.test(v) || /^EAA[A-Za-z0-9]{20,}/.test(v) || /^AC[a-f0-9]{32}:/.test(v) || /^[A-Za-z0-9+/_=-]{32,}$/.test(v) && !/^[a-z]+(-[a-z]+)*$/.test(v) && !v.includes('.');
}

export const redact = (v: string | null | undefined): string => (v ? `[redacted:${v.length}]` : '[unset]');

/**
 * Backends and the resolver run on the shared cloud-neutral secret store (@kiorly/engines `secretStore`, Kiorly Pay G15 / scenario J step 7, WS4 3 Dec 2026). This file keeps
 * the platform's public API (comms, providers, web-push) and its STRICT reference grammar above (a reference must name its store); the cache, the AWS SigV4 client and the
 * Huawei CSMS client are the engine's, so there is one implementation (ADR-100 D1) with version ids, store-reported expiry, the IaC `__UNSET__` sentinel and rotation events.
 */
export interface SecretBackend {
  readonly store: SecretStore;
  get(path: string): Promise<string | null>;
  /** The engine store behind this backend (version, expiry, previous version). Backends without one are adapted by value only. */
  port?(): secretStore.SecretStorePort;
}
export type SecretErrorCode = 'NO_BACKEND' | 'NOT_FOUND' | 'BACKEND_ERROR' | 'BAD_REF' | 'BAD_JSON_KEY' | 'EXPIRED';
export class SecretResolutionError extends Error {
  constructor(public readonly ref: string, public readonly code: SecretErrorCode) { super(`SECRET_${code}: ${ref}`); this.name = 'SecretResolutionError'; }
}

const ENGINE_CODE: Record<secretStore.SecretErrorCode, SecretErrorCode> = {
  BAD_REF: 'BAD_REF', NO_STORE: 'NO_BACKEND', LOCAL_STORE_REFUSED: 'NO_BACKEND', WRONG_ENVIRONMENT: 'NO_BACKEND', NOT_FOUND: 'NOT_FOUND', BACKEND_ERROR: 'BACKEND_ERROR',
  BAD_JSON_KEY: 'BAD_JSON_KEY', EXPIRED: 'EXPIRED', NAME_TOO_LONG: 'BAD_REF',
};
const portOf = (b: SecretBackend): secretStore.SecretStorePort =>
  b.port?.() ?? { kind: b.store, get: async (p: string) => { const v = await b.get(p); return v === null || v === '' ? null : { value: v }; } };

export interface ResolverOptions { ttlMs?: number; now?: () => number; onEvent?: (e: secretStore.SecretEvent) => void }
export class SecretResolver {
  private readonly stores = new Set<SecretStore>();
  private readonly engine: secretStore.SecretResolver;
  constructor(backends: SecretBackend[], opt: ResolverOptions = {}) {
    for (const b of backends) this.stores.add(b.store);
    // Every reference reaches the engine already pinned to its store (the strict grammar above decided it), so `bound` is never used for routing; no local store is registered.
    this.engine = new secretStore.SecretResolver(backends.map(portOf), { bound: 'env', productionClass: true, ttlMs: opt.ttlMs ?? 300_000, now: opt.now, onEvent: opt.onEvent });
  }
  hasBackend(store: SecretStore) { return this.stores.has(store); }
  private pinned(raw: string): { ref: ParsedSecretRef; pinned: string } {
    const ref = parseSecretRef(raw); if (!ref) throw new SecretResolutionError(String(raw).slice(0, 80), 'BAD_REF');
    if (!this.stores.has(ref.store)) throw new SecretResolutionError(ref.raw, 'NO_BACKEND'); // includes `secret:` with no SECRET_STORE bound
    return { ref, pinned: `${ref.store}:${ref.path}${ref.jsonKey ? `#${ref.jsonKey}` : ''}` };
  }
  /** Value of a reference. Throws SecretResolutionError (reference only, never a value). */
  async resolve(raw: string): Promise<string> {
    const { ref, pinned } = this.pinned(raw);
    try { return (await this.engine.resolve(pinned)).reveal(); }
    catch (e) { if (e instanceof secretStore.SecretStoreError) throw new SecretResolutionError(ref.raw, ENGINE_CODE[e.code]); throw new SecretResolutionError(ref.raw, 'BACKEND_ERROR'); }
  }
  /** Presence only (status pages): never returns the value. */
  async describe(raw: string): Promise<{ ref: string; store: SecretStore | null; state: 'SET' | 'MISSING' | 'NO_BACKEND' | 'ERROR' | 'INVALID' }> {
    const ref = parseSecretRef(raw); if (!ref) return { ref: String(raw).slice(0, 80), store: null, state: 'INVALID' };
    try { await this.resolve(raw); return { ref: ref.raw, store: ref.store, state: 'SET' }; }
    catch (e) { const c = (e as SecretResolutionError).code; return { ref: ref.raw, store: ref.store, state: c === 'NOT_FOUND' || c === 'BAD_JSON_KEY' || c === 'EXPIRED' ? 'MISSING' : c === 'NO_BACKEND' ? 'NO_BACKEND' : 'ERROR' }; }
  }
  /** Drop one cached value (rotation event) or all of them. */
  invalidate(raw?: string) { if (raw === undefined) { this.engine.invalidate(); return; } try { this.engine.invalidate(this.pinned(raw).pinned); } catch { /* not resolvable here: nothing cached */ } }
  clear() { this.engine.invalidate(); }
}

export class EnvSecretBackend implements SecretBackend {
  readonly store = 'env' as const;
  constructor(private readonly env: Record<string, string | undefined> = process.env) {}
  async get(name: string) { return (this.env[name] ?? '') || null; }
  port() { return new secretStore.EnvStore(this.env); }
}

type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;
const transportOf = (f?: FetchLike) => providerHost.makeFetchTransport(f ?? fetch);

/**
 * AWS Secrets Manager GetSecretValue (SigV4 over HTTPS, no SDK), through the engine's AwsSecretsManagerStore. Credentials come from the workload role
 * (`credentials()`, platform wiring in common/cloud-credentials); `baseUrl` is a VPC endpoint or the local contract mock. Secret id = the path without its leading "/".
 */
export class AwsSecretsManagerBackend implements SecretBackend {
  readonly store = 'aws-sm' as const;
  private readonly impl: secretStore.AwsSecretsManagerStore;
  constructor(o: { region: string; credentials: () => Promise<{ accessKeyId: string; secretAccessKey: string; sessionToken?: string }>; fetchImpl?: FetchLike; baseUrl?: string }) {
    this.impl = new secretStore.AwsSecretsManagerStore({ region: o.region, credentials: o.credentials, transport: transportOf(o.fetchImpl), ...(o.baseUrl ? { baseUrl: o.baseUrl } : {}) });
  }
  async get(path: string) { return (await this.impl.get(path))?.value ?? null; }
  port() { return this.impl; }
}

/**
 * Huawei Cloud CSMS ShowSecretVersion (`GET {endpoint}/v1/{project_id}/secrets/{name}/versions/latest`, `X-Auth-Token` from the workload agency), through the engine's
 * HuaweiCsmsStore. The endpoint is REQUIRED (HUAWEI_CSMS_ENDPOINT, taken from Huawei's official Regions and Endpoints page): no host is guessed, so a missing endpoint fails closed.
 * `/kiorex/prod/stripe-secret-key` is the secret name `kiorex-prod-stripe-secret-key` (max 64 characters, [A-Za-z0-9_-]).
 */
export class HuaweiCsmsBackend implements SecretBackend {
  readonly store = 'huawei-csms' as const;
  private readonly impl: secretStore.HuaweiCsmsStore;
  constructor(o: { projectId: string; token: () => Promise<string>; endpoint?: string; /** same as endpoint (contract mocks) */ baseUrl?: string; region?: string; fetchImpl?: FetchLike; previousStage?: string }) {
    const endpoint = o.endpoint ?? o.baseUrl;
    if (!endpoint) throw new Error('huawei-csms needs an explicit endpoint (HUAWEI_CSMS_ENDPOINT)');
    this.impl = new secretStore.HuaweiCsmsStore({ endpoint, projectId: o.projectId, token: o.token, transport: transportOf(o.fetchImpl), ...(o.previousStage ? { previousStage: o.previousStage } : {}) });
  }
  static secretName(path: string) { return secretStore.HuaweiCsmsStore.secretName(path); }
  async get(path: string) { return (await this.impl.get(path))?.value ?? null; }
  port() { return this.impl; }
}
