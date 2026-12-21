/**
 * Shared object storage port (CLOSE-027). One small interface with two backends:
 *
 * - `local`: files under a root directory (development, single instance).
 * - `s3`: any S3-compatible service over the REST API with AWS Signature V4 — AWS S3 (kx-test, Frankfurt) and
 *   Huawei OBS / other S3-compatible stores (Cairo cell abstraction) differ only by endpoint and credentials.
 *
 * No AWS SDK: SigV4 is implemented here (verified against the published AWS example) and the transport is an injected
 * `fetch`, so the adapter is unit-testable without a network. Callers encrypt bytes BEFORE `put` (AES-256-GCM).
 * Any configuration or transport problem throws `ObjectStoreUnavailableError` — callers fail closed, never fall back to memory.
 */
import { createHash, createHmac } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve, sep } from 'node:path';

export type ObjectStoreMode = 'local' | 's3';
export type ObjectStoreProvider = 'local' | 'aws' | 'huawei-obs' | 's3-compatible';

export interface ObjectStore {
  readonly mode: ObjectStoreMode;
  readonly provider: ObjectStoreProvider;
  put(key: string, bytes: Buffer, opts?: { contentType?: string }): Promise<void>;
  /** null = the object does not exist (a transport failure throws instead). */
  get(key: string): Promise<Buffer | null>;
  exists(key: string): Promise<boolean>;
  delete(key: string): Promise<void>;
  /** Every key under the prefix (paginated internally). */
  list(prefix: string): Promise<string[]>;
}

export class ObjectStoreUnavailableError extends Error {
  readonly code = 'OBJECT_STORE_UNAVAILABLE';
  constructor(readonly reason: string) {
    super(`object storage unavailable: ${reason}`);
    this.name = 'ObjectStoreUnavailableError';
  }
}

const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9!_.*'()/-]{0,1023}$/;
export function assertObjectKey(key: string): string {
  if (typeof key !== 'string' || !KEY_RE.test(key) || key.includes('..') || key.includes('//')) throw new Error('invalid object key');
  return key;
}

// ── local backend ────────────────────────────────────────────────────────────────────────────────────────────────

export class LocalFsObjectStore implements ObjectStore {
  readonly mode = 'local' as const;
  readonly provider = 'local' as const;
  constructor(private readonly rootDir: string) {}
  private root() { return resolve(this.rootDir); }
  private path(key: string) {
    const root = this.root();
    const p = resolve(root, assertObjectKey(key));
    if (!p.startsWith(root + sep)) throw new Error('invalid object key');
    return p;
  }
  async put(key: string, bytes: Buffer) {
    const p = this.path(key);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, bytes);
  }
  async get(key: string) {
    try { return await readFile(this.path(key)); } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw new ObjectStoreUnavailableError((e as NodeJS.ErrnoException).code ?? 'LOCAL_READ_FAILED');
    }
  }
  async exists(key: string) {
    try { return (await stat(this.path(key))).isFile(); } catch { return false; }
  }
  async delete(key: string) { await rm(this.path(key), { force: true }); }
  async list(prefix: string) {
    const root = this.root();
    const base = resolve(root, prefix.replace(/\/+$/, ''));
    if (base !== root && !base.startsWith(root + sep)) throw new Error('invalid object prefix');
    const out: string[] = [];
    const walk = async (d: string): Promise<void> => {
      let names: string[];
      try { names = await readdir(d); } catch { return; }
      for (const n of names) {
        const p = join(d, n);
        const s = await stat(p).catch(() => null);
        if (!s) continue;
        if (s.isDirectory()) await walk(p);
        else out.push(relative(root, p).split(sep).join('/'));
      }
    };
    await walk(base);
    return out.filter((k) => k.startsWith(prefix)).sort();
  }
}

// ── SigV4 ────────────────────────────────────────────────────────────────────────────────────────────────────────

export interface AwsCredentials { accessKeyId: string; secretAccessKey: string; sessionToken?: string | null; expiresAt?: number | null }

const sha256Hex = (b: string | Buffer) => createHash('sha256').update(b).digest('hex');
const hmac = (k: Buffer | string, s: string) => createHmac('sha256', k).update(s).digest();
export const EMPTY_SHA256 = sha256Hex('');

/** RFC 3986 encoding as SigV4 requires (encodeURIComponent leaves !'()* alone). */
export function sigv4Encode(s: string, keepSlash = false): string {
  const enc = encodeURIComponent(s).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);
  return keepSlash ? enc.replace(/%2F/g, '/') : enc;
}

export interface SignInput {
  method: string;
  host: string;
  /** Already-encoded canonical path (starts with /). */
  path: string;
  query?: Record<string, string>;
  headers: Record<string, string>;
  payloadHash: string;
  region: string;
  service?: string;
  credentials: AwsCredentials;
  /** yyyyMMddTHHmmssZ */
  amzDate: string;
}

/** Returns the Authorization header value plus the signed header set (pure, deterministic). */
export function signV4(input: SignInput): { authorization: string; signature: string; signedHeaders: string; canonicalRequest: string } {
  const service = input.service ?? 's3';
  const date = input.amzDate.slice(0, 8);
  const headers: Record<string, string> = { host: input.host };
  for (const [k, v] of Object.entries(input.headers)) headers[k.toLowerCase()] = String(v).trim().replace(/\s+/g, ' ');
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map((n) => `${n}:${headers[n]}\n`).join('');
  const signedHeaders = names.join(';');
  const q = input.query ?? {};
  const canonicalQuery = Object.keys(q).sort().map((k) => `${sigv4Encode(k)}=${sigv4Encode(q[k] ?? '')}`).join('&');
  const canonicalRequest = [input.method.toUpperCase(), input.path, canonicalQuery, canonicalHeaders, signedHeaders, input.payloadHash].join('\n');
  const scope = `${date}/${input.region}/${service}/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', input.amzDate, scope, sha256Hex(canonicalRequest)].join('\n');
  const kDate = hmac(`AWS4${input.credentials.secretAccessKey}`, date);
  const kSigning = hmac(hmac(hmac(kDate, input.region), service), 'aws4_request');
  const signature = createHmac('sha256', kSigning).update(stringToSign).digest('hex');
  return {
    authorization: `AWS4-HMAC-SHA256 Credential=${input.credentials.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    signature, signedHeaders, canonicalRequest,
  };
}

export const amzDateOf = (d: Date) => d.toISOString().replace(/[-:]/g, '').replace(/\.\d{3}Z$/, 'Z');

// ── credentials (env → container role → instance metadata) ──────────────────────────────────────────────────────

export type FetchFn = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: Buffer | string; signal?: AbortSignal }) => Promise<{
  status: number; ok: boolean; text(): Promise<string>; arrayBuffer(): Promise<ArrayBuffer>; headers: { get(name: string): string | null };
}>;

export type CredentialsProvider = () => Promise<AwsCredentials>;

const timeoutSignal = (ms: number) => AbortSignal.timeout(ms);

/** Static keys first (OBJECT_STORE_* for Huawei / S3-compatible, then AWS_*), then the container role endpoint, then IMDSv2. Cached until 5 min before expiry. */
export function defaultCredentialsProvider(env: NodeJS.ProcessEnv, fetchFn: FetchFn): CredentialsProvider {
  let cached: AwsCredentials | null = null;
  return async () => {
    if (cached && (!cached.expiresAt || cached.expiresAt - 300_000 > Date.now())) return cached;
    const ak = env.OBJECT_STORE_ACCESS_KEY_ID || env.AWS_ACCESS_KEY_ID;
    const sk = env.OBJECT_STORE_SECRET_ACCESS_KEY || env.AWS_SECRET_ACCESS_KEY;
    if (ak && sk) {
      cached = { accessKeyId: ak, secretAccessKey: sk, sessionToken: env.OBJECT_STORE_SESSION_TOKEN || env.AWS_SESSION_TOKEN || null, expiresAt: null };
      return cached;
    }
    const parse = async (r: Awaited<ReturnType<FetchFn>>): Promise<AwsCredentials> => {
      if (!r.ok) throw new ObjectStoreUnavailableError(`credentials endpoint HTTP ${r.status}`);
      const j = JSON.parse(await r.text()) as { AccessKeyId?: string; SecretAccessKey?: string; Token?: string; Expiration?: string };
      if (!j.AccessKeyId || !j.SecretAccessKey) throw new ObjectStoreUnavailableError('credentials endpoint returned no keys');
      return { accessKeyId: j.AccessKeyId, secretAccessKey: j.SecretAccessKey, sessionToken: j.Token ?? null, expiresAt: j.Expiration ? Date.parse(j.Expiration) : null };
    };
    try {
      if (env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI || env.AWS_CONTAINER_CREDENTIALS_FULL_URI) {
        const url = env.AWS_CONTAINER_CREDENTIALS_FULL_URI || `http://169.254.170.2${env.AWS_CONTAINER_CREDENTIALS_RELATIVE_URI}`;
        let auth = env.AWS_CONTAINER_AUTHORIZATION_TOKEN ?? '';
        if (!auth && env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE) auth = (await readFile(env.AWS_CONTAINER_AUTHORIZATION_TOKEN_FILE, 'utf8')).trim();
        cached = await parse(await fetchFn(url, { headers: auth ? { Authorization: auth } : {}, signal: timeoutSignal(2000) }));
        return cached;
      }
      const imds = 'http://169.254.169.254/latest';
      const tok = await fetchFn(`${imds}/api/token`, { method: 'PUT', headers: { 'X-aws-ec2-metadata-token-ttl-seconds': '21600' }, signal: timeoutSignal(1000) });
      if (!tok.ok) throw new ObjectStoreUnavailableError(`IMDS token HTTP ${tok.status}`);
      const h = { 'X-aws-ec2-metadata-token': await tok.text() };
      const roleRes = await fetchFn(`${imds}/meta-data/iam/security-credentials/`, { headers: h, signal: timeoutSignal(1000) });
      if (!roleRes.ok) throw new ObjectStoreUnavailableError(`IMDS role HTTP ${roleRes.status}`);
      const role = (await roleRes.text()).split('\n')[0]!.trim();
      cached = await parse(await fetchFn(`${imds}/meta-data/iam/security-credentials/${encodeURIComponent(role)}`, { headers: h, signal: timeoutSignal(1000) }));
      return cached;
    } catch (e) {
      cached = null;
      if (e instanceof ObjectStoreUnavailableError) throw e;
      throw new ObjectStoreUnavailableError('no object storage credentials (env, container role or instance role)');
    }
  };
}

// ── S3-compatible backend ────────────────────────────────────────────────────────────────────────────────────────

export interface S3StoreConfig {
  provider: Exclude<ObjectStoreProvider, 'local'>;
  bucket: string;
  region: string;
  /** https://… ; default AWS endpoint for the region. Required for Huawei OBS / other S3-compatible services. */
  endpoint?: string | null;
  forcePathStyle?: boolean;
  /** SSE-KMS key for AWS (bucket default encryption applies when unset). */
  sseKmsKeyId?: string | null;
  timeoutMs?: number;
}

const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;

export class S3CompatibleObjectStore implements ObjectStore {
  readonly mode = 's3' as const;
  get provider() { return this.cfg.provider; }
  private readonly base: URL;
  constructor(
    private readonly cfg: S3StoreConfig,
    private readonly credentials: CredentialsProvider,
    private readonly fetchFn: FetchFn,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (!BUCKET_RE.test(cfg.bucket)) throw new ObjectStoreUnavailableError('bucket name missing or invalid');
    if (!/^[a-z0-9-]{2,32}$/.test(cfg.region)) throw new ObjectStoreUnavailableError('region missing or invalid');
    const endpoint = cfg.endpoint?.trim() || (cfg.provider === 'aws' ? `https://s3.${cfg.region}.amazonaws.com` : '');
    if (!endpoint) throw new ObjectStoreUnavailableError(`endpoint required for provider ${cfg.provider}`);
    let u: URL;
    try { u = new URL(endpoint); } catch { throw new ObjectStoreUnavailableError('endpoint is not a URL'); }
    if (u.protocol !== 'https:' && !/^(127\.0\.0\.1|localhost)$/.test(u.hostname)) throw new ObjectStoreUnavailableError('endpoint must be https');
    this.base = u;
  }

  private target(key: string | null): { url: string; host: string; path: string } {
    const encKey = key == null ? '' : sigv4Encode(assertObjectKey(key), true);
    if (this.cfg.forcePathStyle || this.cfg.bucket.includes('.')) {
      const path = `/${this.cfg.bucket}${key == null ? '' : `/${encKey}`}`;
      return { url: `${this.base.origin}${path}`, host: this.base.host, path };
    }
    const host = `${this.cfg.bucket}.${this.base.host}`;
    const path = key == null ? '/' : `/${encKey}`;
    return { url: `${this.base.protocol}//${host}${path}`, host, path };
  }

  private async send(method: string, key: string | null, opts: { body?: Buffer; query?: Record<string, string>; headers?: Record<string, string> } = {}) {
    const creds = await this.credentials();
    const t = this.target(key);
    const payloadHash = opts.body ? sha256Hex(opts.body) : EMPTY_SHA256;
    const amzDate = amzDateOf(this.now());
    const headers: Record<string, string> = { ...(opts.headers ?? {}), 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
    const signed = signV4({ method, host: t.host, path: t.path, query: opts.query, headers, payloadHash, region: this.cfg.region, credentials: creds, amzDate });
    const qs = opts.query && Object.keys(opts.query).length
      ? `?${Object.keys(opts.query).sort().map((k) => `${sigv4Encode(k)}=${sigv4Encode(opts.query![k]!)}`).join('&')}` : '';
    try {
      return await this.fetchFn(`${t.url}${qs}`, {
        method, body: opts.body, headers: { ...headers, Authorization: signed.authorization }, signal: AbortSignal.timeout(this.cfg.timeoutMs ?? 10_000),
      });
    } catch (e) {
      throw new ObjectStoreUnavailableError(`transport ${(e as Error).name}`);
    }
  }

  private fail(op: string, status: number): never { throw new ObjectStoreUnavailableError(`${op} HTTP ${status}`); }

  async put(key: string, bytes: Buffer, opts?: { contentType?: string }) {
    const headers: Record<string, string> = { 'content-type': opts?.contentType ?? 'application/octet-stream' };
    if (this.cfg.sseKmsKeyId) { headers['x-amz-server-side-encryption'] = 'aws:kms'; headers['x-amz-server-side-encryption-aws-kms-key-id'] = this.cfg.sseKmsKeyId; }
    const r = await this.send('PUT', key, { body: bytes, headers });
    if (!r.ok) this.fail('PUT', r.status);
  }
  async get(key: string) {
    const r = await this.send('GET', key);
    if (r.status === 404) return null;
    if (!r.ok) this.fail('GET', r.status);
    return Buffer.from(await r.arrayBuffer());
  }
  async exists(key: string) {
    const r = await this.send('HEAD', key);
    if (r.status === 404) return false;
    if (!r.ok) this.fail('HEAD', r.status);
    return true;
  }
  async delete(key: string) {
    const r = await this.send('DELETE', key);
    if (!r.ok && r.status !== 404) this.fail('DELETE', r.status);
  }
  async list(prefix: string) {
    const keys: string[] = [];
    let token: string | null = null;
    for (let page = 0; page < 100; page++) {
      const query: Record<string, string> = { 'list-type': '2', prefix };
      if (token) query['continuation-token'] = token;
      const r = await this.send('GET', null, { query });
      if (!r.ok) this.fail('LIST', r.status);
      const xml = await r.text();
      for (const m of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) keys.push(xmlUnescape(m[1]!));
      const truncated = /<IsTruncated>true<\/IsTruncated>/.test(xml);
      token = truncated ? xmlUnescape(/<NextContinuationToken>([\s\S]*?)<\/NextContinuationToken>/.exec(xml)?.[1] ?? '') || null : null;
      if (!token) break;
    }
    return keys;
  }
}

const xmlUnescape = (s: string) => s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&amp;/g, '&');

// ── factory ──────────────────────────────────────────────────────────────────────────────────────────────────────

export interface ObjectStoreEnvOptions {
  /** Env var naming the mode for this consumer (falls back to STORAGE_MODE). */
  modeEnv?: string;
  /** Consumer-specific bucket env (falls back to OBJECT_STORE_BUCKET, then S3_UPLOAD_BUCKET). */
  bucketEnv?: string;
  localDir: string;
}

export function objectStoreModeFromEnv(env: NodeJS.ProcessEnv, modeEnv?: string): ObjectStoreMode {
  const v = ((modeEnv ? env[modeEnv] : undefined) || env.STORAGE_MODE || 'local').trim().toLowerCase();
  return v === 's3' ? 's3' : 'local';
}

/** Build the configured store. In s3 mode any missing setting throws ObjectStoreUnavailableError (fail closed). */
export function createObjectStoreFromEnv(env: NodeJS.ProcessEnv, opts: ObjectStoreEnvOptions, fetchFn: FetchFn = globalThis.fetch as unknown as FetchFn): ObjectStore {
  if (objectStoreModeFromEnv(env, opts.modeEnv) === 'local') return new LocalFsObjectStore(opts.localDir);
  const providerRaw = (env.OBJECT_STORE_PROVIDER || 'aws').trim().toLowerCase();
  const provider = (['aws', 'huawei-obs', 's3-compatible'] as const).find((p) => p === providerRaw);
  if (!provider) throw new ObjectStoreUnavailableError(`unknown OBJECT_STORE_PROVIDER ${providerRaw}`);
  const bucket = ((opts.bucketEnv ? env[opts.bucketEnv] : '') || env.OBJECT_STORE_BUCKET || env.S3_UPLOAD_BUCKET || '').trim();
  const region = (env.OBJECT_STORE_REGION || env.AWS_REGION || env.AWS_DEFAULT_REGION || '').trim();
  return new S3CompatibleObjectStore(
    {
      provider, bucket, region,
      endpoint: env.OBJECT_STORE_ENDPOINT || null,
      forcePathStyle: env.OBJECT_STORE_FORCE_PATH_STYLE === 'true',
      sseKmsKeyId: env.OBJECT_STORE_SSE_KMS_KEY_ID || null,
    },
    defaultCredentialsProvider(env, fetchFn),
    fetchFn,
  );
}
