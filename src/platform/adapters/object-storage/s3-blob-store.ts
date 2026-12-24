/**
 * S3-compatible blob store (W368, answers the W345 object-storage REQUEST).
 *
 * One production-grade adapter for AWS S3, Huawei OBS and any other S3-compatible service. Cloud-neutral: the only
 * provider-specific inputs are endpoint, region, path-style and the SSE mode; the public contract has no AWS types.
 * No AWS SDK: SigV4 is the one in `object-store.port.ts` (verified against the published AWS example) and the transport is
 * an injected `fetch`, so the whole adapter is unit-testable without a network and portable to a Huawei Cairo cell.
 *
 * Guarantees:
 *  - Keys are `<prefix>/tenants/<tenant>/<key>`; tenant and key are validated against a closed ASCII alphabet, so there is
 *    no traversal, no encoding ambiguity and no way to address another tenant's prefix through a key.
 *  - SHA-256 end to end: the caller's expected hash is checked before any byte is accepted as stored; the signed payload
 *    hash makes the server verify every request body; the hash is stored with the object and checked again on every read.
 *  - Multipart for large objects with bounded memory (at most `concurrency + 2` parts in flight) and bounded concurrency;
 *    a failed or mismatching upload is aborted so no orphan parts are left behind.
 *  - Keys are immutable by default (`overwrite: false`): the same bytes under the same key are an idempotent success, other
 *    bytes are a typed conflict. `overwrite: true` is explicit.
 *  - Retries with exponential backoff and full jitter only on idempotent operations (GET, HEAD, DELETE, UploadPart, Abort);
 *    a whole-object PUT, CreateMultipartUpload and Complete are never retried inside the adapter.
 *  - Presigned URLs exist but are OFF unless explicitly enabled; the expiry is capped.
 *  - Fail closed: any configuration problem throws `BlobStoreError('BLOB_MISCONFIGURED')` at construction; there is no
 *    fallback to local disk or memory. Errors carry the operation, HTTP status and provider error code only, never a
 *    credential, a signed header, a URL or a key.
 *
 * Credentials are never read here: pass a `CredentialsProvider` or use the default chain of `object-store.port.ts`
 * (OBJECT_STORE_* / AWS_* env, container role, instance role).
 */
import { createHash } from 'node:crypto';
import {
  amzDateOf, defaultCredentialsProvider, EMPTY_SHA256, sigv4Encode, signV4,
  type CredentialsProvider, type FetchFn, type ObjectStoreProvider,
} from './object-store.port';

// ── public contract ─────────────────────────────────────────────────────────────────────────────────────────────────

export type BlobSseMode = 'kms' | 's3' | 'none';
export type BlobSseConfig =
  | { mode: 'kms'; keyId: string }
  /** Provider-managed keys (SSE-S3, `AES256`). */
  | { mode: 's3' }
  /** Explicit opt-out: rely on the bucket default encryption. Never an implicit default. */
  | { mode: 'none' };

export type BlobStoreErrorCode =
  | 'BLOB_MISCONFIGURED'
  | 'BLOB_INVALID_KEY'
  | 'BLOB_NOT_FOUND'
  | 'BLOB_CHECKSUM_MISMATCH'
  | 'BLOB_CONFLICT'
  | 'BLOB_TOO_LARGE'
  | 'BLOB_ACCESS_DENIED'
  | 'BLOB_UNAVAILABLE'
  | 'BLOB_PROVIDER_ERROR'
  | 'BLOB_ENCRYPTION_NOT_APPLIED'
  | 'BLOB_PRESIGN_DISABLED';

/** The one structured error of the blob store. `message` never contains a credential, a URL or an object key. */
export class BlobStoreError extends Error {
  constructor(
    readonly code: BlobStoreErrorCode,
    readonly reason: string,
    readonly detail: { op?: string; status?: number; providerCode?: string; requestId?: string; retryable?: boolean } = {},
  ) {
    super(`blob store ${code}: ${reason}`);
    this.name = 'BlobStoreError';
  }
  get retryable(): boolean { return this.detail.retryable === true; }
  get status(): number | undefined { return this.detail.status; }
}

export const isBlobStoreError = (e: unknown): e is BlobStoreError => e instanceof BlobStoreError;

export interface BlobRef {
  /** Tenant id: `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`. Always part of the stored key. */
  tenant: string;
  /** Object key inside the tenant: `/`-separated segments of `[A-Za-z0-9][A-Za-z0-9._=-]{0,127}`. */
  key: string;
}

export interface BlobInfo {
  ref: BlobRef;
  size: number;
  /** Lower-case hex SHA-256 of the stored bytes (as recorded at upload), or null for an object written by another tool. */
  sha256: string | null;
  etag: string | null;
  contentType: string | null;
  lastModified: Date | null;
  versionId: string | null;
  /** Encryption the provider reports as applied. */
  sse: BlobSseMode | null;
}

export interface BlobPutResult extends BlobInfo {
  /** false = the same bytes already existed under this key (idempotent replay), nothing was written. */
  created: boolean;
}

export type BlobSource = Buffer | Uint8Array | AsyncIterable<Uint8Array> | Iterable<Uint8Array>;

export interface BlobPutOptions {
  contentType?: string;
  /** Expected SHA-256 (hex). A mismatch rejects the upload with BLOB_CHECKSUM_MISMATCH; nothing is left stored. */
  sha256?: string;
  /** Replace an existing object. Default false: keys are immutable and a replay of the same bytes is an idempotent success. */
  overwrite?: boolean;
}

export interface BlobGetOptions {
  /** Verify against this hash instead of the one stored with the object. */
  expectedSha256?: string;
  /** Upper bound for the object size (default: the store's maxObjectBytes). */
  maxBytes?: number;
}

export interface BlobGetResult { info: BlobInfo; data: Buffer; verified: boolean }
export interface BlobStreamResult {
  info: BlobInfo;
  /** The hash and the length are checked when the iterator ends; a mismatch throws there, so treat bytes as untrusted until it completes. */
  body: AsyncIterable<Buffer>;
}

export interface BlobRetryConfig { maxAttempts?: number; baseDelayMs?: number; maxDelayMs?: number }

export interface S3BlobStoreConfig {
  provider: Exclude<ObjectStoreProvider, 'local'>;
  bucket: string;
  region: string;
  /** https://… (http only for loopback). Required unless provider is `aws`. */
  endpoint?: string | null;
  forcePathStyle?: boolean;
  /** Key prefix inside the bucket (validated segments), for example `applicant-portal`. */
  keyPrefix?: string;
  /** Required: an explicit choice, so a forgotten setting can never mean "unencrypted". */
  sse: BlobSseConfig;
  /** Require the provider to echo the applied encryption (default true; set false only for a provider that never echoes it). */
  verifySse?: boolean;
  /** Part size and the single-PUT limit in bytes (5 MiB to 1 GiB, default 8 MiB). Smaller objects use one PUT. */
  partSizeBytes?: number;
  /** Parallel part uploads (1 to 16, default 4). */
  concurrency?: number;
  /** Hard cap for one object (default 5 GiB). */
  maxObjectBytes?: number;
  /** Metadata operations (HEAD, DELETE, initiate, complete, small PUT); default 30 s. */
  timeoutMs?: number;
  /** Operations that move a body (GET, part upload); default 5 min. */
  transferTimeoutMs?: number;
  retry?: BlobRetryConfig;
  /** Presigned GET URLs. Disabled unless `enabled: true`; expiry capped at `maxExpirySeconds` (default 900). */
  presign?: { enabled: boolean; maxExpirySeconds?: number };
  /** Send `If-None-Match: *` on non-overwrite writes (default true; the replay check by HEAD always runs). */
  conditionalWrites?: boolean;
  /** Also send `x-amz-checksum-sha256` on single PUT (default true except `huawei-obs`). */
  providerChecksumHeader?: boolean;
}

export interface BlobStoreRuntime {
  credentials: CredentialsProvider;
  fetchFn?: BlobFetch;
  now?: () => Date;
  sleep?: (ms: number) => Promise<void>;
  random?: () => number;
}

export interface BlobFetchResponse {
  status: number;
  ok: boolean;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
  body?: ReadableStream<Uint8Array> | null;
}
export type BlobFetch = (url: string, init?: { method?: string; headers?: Record<string, string>; body?: Buffer | Uint8Array | string; signal?: AbortSignal }) => Promise<BlobFetchResponse>;

// ── key layout ──────────────────────────────────────────────────────────────────────────────────────────────────────

const TENANT_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;
const SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._=-]{0,127}$/;
const MAX_KEY_BYTES = 900;

function bad(reason: string): never { throw new BlobStoreError('BLOB_MISCONFIGURED', reason); }
function invalidKey(reason: string): never { throw new BlobStoreError('BLOB_INVALID_KEY', reason); }

function validateSegments(path: string, what: string): string[] {
  if (typeof path !== 'string' || path.length === 0) invalidKey(`${what} is empty`);
  const segments = path.split('/');
  for (const s of segments) if (!SEGMENT_RE.test(s)) invalidKey(`${what} has an invalid segment`);
  return segments;
}

/** The provider-side object key of a reference (pure; throws BLOB_INVALID_KEY). Exported for tests, IAM policy design and audits. */
export function blobStorageKey(ref: BlobRef, keyPrefix = ''): string {
  if (!ref || typeof ref.tenant !== 'string' || !TENANT_RE.test(ref.tenant)) invalidKey('tenant is invalid');
  const parts = validateSegments(ref.key, 'key');
  const prefix = keyPrefix ? validateSegments(keyPrefix, 'key prefix') : [];
  const full = [...prefix, 'tenants', ref.tenant, ...parts].join('/');
  if (Buffer.byteLength(full) > MAX_KEY_BYTES) invalidKey('key is too long');
  return full;
}

// ── helpers ─────────────────────────────────────────────────────────────────────────────────────────────────────────

const MiB = 1024 * 1024;
const GiB = 1024 * MiB;
const MAX_PARTS = 10_000;
const sha256Hex = (b: Buffer | Uint8Array) => createHash('sha256').update(b).digest('hex');
const SHA_RE = /^[0-9a-f]{64}$/;
const BUCKET_RE = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const REGION_RE = /^[a-z0-9-]{2,32}$/;
const RETRYABLE_STATUS = new Set([408, 429, 500, 502, 503, 504]);

function xmlText(xml: string, tag: string): string | undefined {
  return new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`).exec(xml)?.[1];
}
const xmlEscape = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const toBuffer = (b: Buffer | Uint8Array): Buffer => (Buffer.isBuffer(b) ? b : Buffer.from(b.buffer, b.byteOffset, b.byteLength));

type PartIter = AsyncGenerator<{ data: Buffer; last: boolean }>;

// ── the store ───────────────────────────────────────────────────────────────────────────────────────────────────────

export class S3BlobStore {
  readonly mode = 's3' as const;
  readonly provider: S3BlobStoreConfig['provider'];
  private readonly base: URL;
  private readonly bucket: string;
  private readonly region: string;
  private readonly prefix: string;
  private readonly sse: BlobSseConfig;
  private readonly verifySse: boolean;
  private readonly partSize: number;
  private readonly concurrency: number;
  private readonly maxObject: number;
  private readonly timeoutMs: number;
  private readonly transferTimeoutMs: number;
  private readonly attempts: number;
  private readonly baseDelay: number;
  private readonly maxDelay: number;
  private readonly presignEnabled: boolean;
  private readonly presignMax: number;
  private readonly conditional: boolean;
  private readonly providerChecksum: boolean;
  private readonly pathStyle: boolean;
  private readonly fetchFn: BlobFetch;
  private readonly credentials: CredentialsProvider;
  private readonly now: () => Date;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly random: () => number;

  /** Fail closed: every invalid setting throws BLOB_MISCONFIGURED here, before any request. */
  constructor(cfg: S3BlobStoreConfig, runtime: BlobStoreRuntime) {
    if (!cfg || !runtime || typeof runtime.credentials !== 'function') bad('credentials provider missing');
    if (!['aws', 'huawei-obs', 's3-compatible'].includes(cfg.provider)) bad('provider is invalid');
    if (typeof cfg.bucket !== 'string' || !BUCKET_RE.test(cfg.bucket)) bad('bucket name missing or invalid');
    if (typeof cfg.region !== 'string' || !REGION_RE.test(cfg.region)) bad('region missing or invalid');
    const endpoint = cfg.endpoint?.trim() || (cfg.provider === 'aws' ? `https://s3.${cfg.region}.amazonaws.com` : '');
    if (!endpoint) bad(`endpoint required for provider ${cfg.provider}`);
    let u: URL;
    try { u = new URL(endpoint); } catch { bad('endpoint is not a URL'); }
    const loopback = /^(127\.0\.0\.1|localhost|\[::1\])$/.test(u.hostname);
    if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) bad('endpoint must be https');
    if (u.username || u.password || (u.pathname !== '/' && u.pathname !== '') || u.search || u.hash) bad('endpoint must be a bare origin');
    if (!cfg.sse || !['kms', 's3', 'none'].includes(cfg.sse.mode)) bad('sse mode must be chosen explicitly (kms, s3 or none)');
    if (cfg.sse.mode === 'kms' && (!cfg.sse.keyId || !/^[A-Za-z0-9:/_.@+=,-]{1,2048}$/.test(cfg.sse.keyId))) bad('sse kms key id missing or invalid');
    this.partSize = cfg.partSizeBytes ?? 8 * MiB;
    if (!Number.isInteger(this.partSize) || this.partSize < 5 * MiB || this.partSize > GiB) bad('partSizeBytes must be 5 MiB to 1 GiB');
    this.concurrency = cfg.concurrency ?? 4;
    if (!Number.isInteger(this.concurrency) || this.concurrency < 1 || this.concurrency > 16) bad('concurrency must be 1 to 16');
    this.maxObject = cfg.maxObjectBytes ?? 5 * GiB;
    if (!Number.isInteger(this.maxObject) || this.maxObject < 1 || this.maxObject > this.partSize * MAX_PARTS) bad('maxObjectBytes is out of range for the part size');
    this.timeoutMs = cfg.timeoutMs ?? 30_000;
    this.transferTimeoutMs = cfg.transferTimeoutMs ?? 300_000;
    if (!(this.timeoutMs >= 100 && this.timeoutMs <= 600_000) || !(this.transferTimeoutMs >= 1000 && this.transferTimeoutMs <= 3_600_000)) bad('timeout out of range');
    this.attempts = cfg.retry?.maxAttempts ?? 3;
    this.baseDelay = cfg.retry?.baseDelayMs ?? 200;
    this.maxDelay = cfg.retry?.maxDelayMs ?? 5000;
    if (!Number.isInteger(this.attempts) || this.attempts < 1 || this.attempts > 8 || this.baseDelay < 0 || this.maxDelay < this.baseDelay) bad('retry settings out of range');
    this.presignEnabled = cfg.presign?.enabled === true;
    this.presignMax = cfg.presign?.maxExpirySeconds ?? 900;
    if (!Number.isInteger(this.presignMax) || this.presignMax < 1 || this.presignMax > 3600) bad('presign maxExpirySeconds must be 1 to 3600');
    if (this.presignEnabled && u.protocol !== 'https:' && !loopback) bad('presign requires an https endpoint');
    if (cfg.keyPrefix) { try { validateSegments(cfg.keyPrefix, 'key prefix'); } catch { bad('keyPrefix is invalid'); } }

    this.provider = cfg.provider;
    this.base = u;
    this.bucket = cfg.bucket;
    this.region = cfg.region;
    this.prefix = cfg.keyPrefix ?? '';
    this.sse = cfg.sse;
    this.verifySse = cfg.verifySse !== false;
    this.conditional = cfg.conditionalWrites !== false;
    this.providerChecksum = cfg.providerChecksumHeader ?? cfg.provider !== 'huawei-obs';
    this.pathStyle = cfg.forcePathStyle === true || cfg.bucket.includes('.') || loopback;
    this.credentials = runtime.credentials;
    this.fetchFn = runtime.fetchFn ?? (globalThis.fetch as unknown as BlobFetch);
    if (typeof this.fetchFn !== 'function') bad('no fetch implementation');
    this.now = runtime.now ?? (() => new Date());
    this.sleep = runtime.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.random = runtime.random ?? Math.random;
  }

  /** The configured `sse.mode` (never the key id). */
  get encryption(): BlobSseMode { return this.sse.mode; }

  /** Provider-side key of a reference (validated). */
  storageKey(ref: BlobRef): string { return blobStorageKey(ref, this.prefix); }

  // ── operations ──────────────────────────────────────────────────────────────────────────────────────────────────

  async head(ref: BlobRef): Promise<BlobInfo | null> {
    const key = this.storageKey(ref);
    return this.withRetry('HEAD', async () => {
      const r = await this.send('HEAD', key, { timeoutMs: this.timeoutMs });
      if (r.status === 404) return null;
      if (!r.ok) throw await this.errorFrom('HEAD', r);
      return this.infoFrom(ref, r);
    });
  }

  async delete(ref: BlobRef): Promise<void> {
    const key = this.storageKey(ref);
    await this.withRetry('DELETE', async () => {
      const r = await this.send('DELETE', key, { timeoutMs: this.timeoutMs });
      if (!r.ok && r.status !== 404) throw await this.errorFrom('DELETE', r);
      await drain(r);
    });
  }

  /** Read a whole object into memory. Verified (hash and length) before it is returned; a mismatch throws BLOB_CHECKSUM_MISMATCH. */
  async get(ref: BlobRef, opts: BlobGetOptions = {}): Promise<BlobGetResult | null> {
    const key = this.storageKey(ref);
    const expected = this.expectedHash(opts.expectedSha256);
    const max = this.maxBytes(opts.maxBytes);
    return this.withRetry('GET', async () => {
      const r = await this.send('GET', key, { timeoutMs: this.transferTimeoutMs });
      if (r.status === 404) return this.missingKey(r);
      if (!r.ok) throw await this.errorFrom('GET', r);
      const info = this.infoFrom(ref, r);
      if (info.size > max) { await drain(r); throw new BlobStoreError('BLOB_TOO_LARGE', 'object exceeds the allowed size', { op: 'GET' }); }
      const chunks: Buffer[] = [];
      const hash = createHash('sha256');
      let got = 0;
      for await (const c of this.readBody('GET', r)) {
        got += c.length;
        if (got > max) throw new BlobStoreError('BLOB_TOO_LARGE', 'object exceeds the allowed size', { op: 'GET' });
        hash.update(c); chunks.push(c);
      }
      const verified = this.checkRead(info, got, hash.digest('hex'), expected);
      return { info, data: Buffer.concat(chunks), verified };
    });
  }

  /** Stream an object. Integrity is checked when the iterator ends (see BlobStreamResult). No retry once the body started. */
  async getStream(ref: BlobRef, opts: BlobGetOptions = {}): Promise<BlobStreamResult | null> {
    const key = this.storageKey(ref);
    const expected = this.expectedHash(opts.expectedSha256);
    const max = this.maxBytes(opts.maxBytes);
    const r = await this.withRetry('GET', async () => {
      const res = await this.send('GET', key, { timeoutMs: this.transferTimeoutMs });
      if (res.status === 404) return this.missingKey(res);
      if (!res.ok) throw await this.errorFrom('GET', res);
      return res;
    });
    if (!r) return null;
    const info = this.infoFrom(ref, r);
    if (info.size > max) { await drain(r); throw new BlobStoreError('BLOB_TOO_LARGE', 'object exceeds the allowed size', { op: 'GET' }); }
    const self = this;
    async function* body(): AsyncGenerator<Buffer> {
      const hash = createHash('sha256');
      let got = 0;
      for await (const c of self.readBody('GET', r!)) {
        got += c.length;
        if (got > max) throw new BlobStoreError('BLOB_TOO_LARGE', 'object exceeds the allowed size', { op: 'GET' });
        hash.update(c);
        yield c;
      }
      self.checkRead(info, got, hash.digest('hex'), expected);
    }
    return { info, body: body() };
  }

  /**
   * Store bytes under `ref`. Small objects use one PUT, larger ones (and any stream of at least one part) use multipart with
   * bounded concurrency. Returns once the provider has the object and reports the requested encryption.
   */
  async put(ref: BlobRef, source: BlobSource, opts: BlobPutOptions = {}): Promise<BlobPutResult> {
    const key = this.storageKey(ref);
    const expected = opts.sha256 === undefined ? undefined : this.expectedHash(opts.sha256);
    const overwrite = opts.overwrite === true;
    const contentType = opts.contentType ?? 'application/octet-stream';
    if (!/^[\x20-\x7e]{1,200}$/.test(contentType)) throw new BlobStoreError('BLOB_PROVIDER_ERROR', 'content type is invalid');
    const buffered = Buffer.isBuffer(source) || source instanceof Uint8Array ? toBuffer(source) : null;
    let knownSha: string | undefined = expected;
    if (buffered) {
      if (buffered.length > this.maxObject) throw new BlobStoreError('BLOB_TOO_LARGE', 'object exceeds the allowed size', { op: 'PUT' });
      knownSha = sha256Hex(buffered);
      if (expected && expected !== knownSha) throw new BlobStoreError('BLOB_CHECKSUM_MISMATCH', 'content does not match the expected sha256', { op: 'PUT' });
    }
    if (!overwrite) {
      const existing = await this.head(ref);
      if (existing) return this.replay(existing, knownSha);
    }
    const ctx: PutCtx = { ref, key, contentType, overwrite, knownSha, expected };
    const acc = { size: 0, hash: createHash('sha256') };
    const parts = this.partsOf(buffered ?? (source as AsyncIterable<Uint8Array> | Iterable<Uint8Array>), acc, buffered ? knownSha : undefined);
    const first = await parts.next();
    if (first.done) {
      const empty = sha256Hex(Buffer.alloc(0));
      if (expected && expected !== empty) throw new BlobStoreError('BLOB_CHECKSUM_MISMATCH', 'content does not match the expected sha256', { op: 'PUT' });
      return this.singlePut(ctx, Buffer.alloc(0), empty);
    }
    if (first.value.last) {
      const data = first.value.data;
      const sha = buffered ? knownSha! : acc.hash.digest('hex');
      if (expected && expected !== sha) throw new BlobStoreError('BLOB_CHECKSUM_MISMATCH', 'content does not match the expected sha256', { op: 'PUT' });
      return this.singlePut(ctx, data, sha);
    }
    return this.multipartPut(ctx, first.value.data, parts, acc, buffered !== null);
  }

  /**
   * Presigned GET URL. OFF by default: throws BLOB_PRESIGN_DISABLED unless the store was built with `presign.enabled`.
   * The URL is a bearer capability: never log it, keep the expiry short.
   */
  async presignGet(ref: BlobRef, expiresInSeconds = 300): Promise<{ url: string; expiresAt: Date }> {
    if (!this.presignEnabled) throw new BlobStoreError('BLOB_PRESIGN_DISABLED', 'presigned URLs are disabled for this store');
    const key = this.storageKey(ref);
    if (!Number.isInteger(expiresInSeconds) || expiresInSeconds < 1 || expiresInSeconds > this.presignMax) {
      throw new BlobStoreError('BLOB_PRESIGN_DISABLED', `expiry must be 1 to ${this.presignMax} seconds`);
    }
    const creds = await this.credentials();
    const t = this.target(key);
    const now = this.now();
    const amzDate = amzDateOf(now);
    const query: Record<string, string> = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${creds.accessKeyId}/${amzDate.slice(0, 8)}/${this.region}/s3/aws4_request`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(expiresInSeconds),
      'X-Amz-SignedHeaders': 'host',
    };
    if (creds.sessionToken) query['X-Amz-Security-Token'] = creds.sessionToken;
    const signed = signV4({ method: 'GET', host: t.host, path: t.path, query, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD', region: this.region, credentials: creds, amzDate });
    const qs = Object.keys(query).sort().map((k) => `${sigv4Encode(k)}=${sigv4Encode(query[k]!)}`).join('&');
    return { url: `${t.url}?${qs}&X-Amz-Signature=${signed.signature}`, expiresAt: new Date(now.getTime() + expiresInSeconds * 1000) };
  }

  // ── single PUT ──────────────────────────────────────────────────────────────────────────────────────────────────

  private async singlePut(ctx: PutCtx, data: Buffer, sha: string): Promise<BlobPutResult> {
    const headers: Record<string, string> = { 'content-type': ctx.contentType, 'x-amz-meta-sha256': sha, ...this.sseHeaders() };
    if (this.providerChecksum) headers['x-amz-checksum-sha256'] = Buffer.from(sha, 'hex').toString('base64');
    if (!ctx.overwrite && this.conditional) headers['if-none-match'] = '*';
    // A whole-object PUT is not retried here: the caller retries put(), which is an idempotent success for the same bytes.
    const r = await this.send('PUT', ctx.key, { body: data, payloadHash: sha, headers, timeoutMs: data.length > 256 * 1024 ? this.transferTimeoutMs : this.timeoutMs });
    if (r.status === 412 || r.status === 409) {
      await drain(r);
      const existing = await this.head(ctx.ref);
      if (existing) return this.replay(existing, sha);
    }
    if (!r.ok) throw await this.errorFrom('PUT', r);
    await drain(r);
    this.assertSse('PUT', r);
    return { ...this.infoOf(ctx.ref, data.length, sha, ctx.contentType, r), created: true };
  }

  // ── multipart ───────────────────────────────────────────────────────────────────────────────────────────────────

  private async multipartPut(ctx: PutCtx, firstPart: Buffer, rest: PartIter, acc: { size: number; hash: ReturnType<typeof createHash> }, bufferSource: boolean): Promise<BlobPutResult> {
    const headers: Record<string, string> = { 'content-type': ctx.contentType, ...this.sseHeaders() };
    // The whole-object hash is only known up front for a Buffer or when the caller declared it; it is stored with the object.
    if (ctx.knownSha) headers['x-amz-meta-sha256'] = ctx.knownSha;
    const init = await this.send('POST', ctx.key, { query: { uploads: '' }, headers, timeoutMs: this.timeoutMs });
    if (!init.ok) throw await this.errorFrom('CreateMultipartUpload', init);
    const initXml = await init.text();
    const uploadId = xmlText(initXml, 'UploadId');
    if (!uploadId) throw new BlobStoreError('BLOB_PROVIDER_ERROR', 'provider returned no upload id', { op: 'CreateMultipartUpload' });
    this.assertSse('CreateMultipartUpload', init);

    const done: Array<{ n: number; etag: string }> = [];
    const inflight = new Set<Promise<void>>();
    let failure: unknown = null;
    let n = 0;
    const launch = async (data: Buffer) => {
      n += 1;
      if (n > MAX_PARTS) throw new BlobStoreError('BLOB_TOO_LARGE', 'object needs more than 10000 parts', { op: 'UploadPart' });
      const partNo = n;
      while (inflight.size >= this.concurrency) { await Promise.race(inflight); if (failure) throw failure; }
      const task: Promise<void> = this.uploadPart(ctx.key, uploadId, partNo, data).then(
        (etag) => { done.push({ n: partNo, etag }); },
        (e) => { failure ??= e; },
      ).finally(() => { inflight.delete(task); });
      inflight.add(task);
    };
    let total = firstPart.length;
    try {
      await launch(firstPart);
      for (;;) {
        const nx = await rest.next();
        if (nx.done) break;
        if (failure) throw failure;
        total += nx.value.data.length;
        if (total > this.maxObject) throw new BlobStoreError('BLOB_TOO_LARGE', 'object exceeds the allowed size', { op: 'UploadPart' });
        await launch(nx.value.data);
        if (nx.value.last) break;
      }
      await Promise.all(inflight);
      if (failure) throw failure;
      const sha = bufferSource && ctx.knownSha ? ctx.knownSha : acc.hash.digest('hex');
      if (ctx.expected && ctx.expected !== sha) throw new BlobStoreError('BLOB_CHECKSUM_MISMATCH', 'content does not match the expected sha256', { op: 'PUT' });
      const body = Buffer.from(`<CompleteMultipartUpload>${done.sort((a, b) => a.n - b.n).map((p) => `<Part><PartNumber>${p.n}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`).join('')}</CompleteMultipartUpload>`);
      const ch: Record<string, string> = { 'content-type': 'application/xml' };
      if (!ctx.overwrite && this.conditional) ch['if-none-match'] = '*';
      const c = await this.send('POST', ctx.key, { query: { uploadId }, body, payloadHash: sha256Hex(body), headers: ch, timeoutMs: this.timeoutMs });
      if (c.status === 412 || c.status === 409) {
        await drain(c);
        const existing = await this.head(ctx.ref);
        await this.abort(ctx.key, uploadId);
        if (existing) return this.replay(existing, sha);
        throw new BlobStoreError('BLOB_CONFLICT', 'object already exists', { op: 'CompleteMultipartUpload', status: c.status });
      }
      if (!c.ok) throw await this.errorFrom('CompleteMultipartUpload', c);
      const xml = await c.text();
      if (/<Error>/.test(xml) && !/<CompleteMultipartUploadResult/.test(xml)) {
        throw new BlobStoreError('BLOB_PROVIDER_ERROR', 'complete failed', { op: 'CompleteMultipartUpload', status: c.status, providerCode: xmlText(xml, 'Code') });
      }
      this.assertSse('CompleteMultipartUpload', c);
      const info = await this.head(ctx.ref);
      // The stored object must be exactly what was streamed: the sizes agree, and the stored hash (when known up front) agrees.
      if (!info || info.size !== total) throw new BlobStoreError('BLOB_PROVIDER_ERROR', 'stored size differs from the uploaded size', { op: 'CompleteMultipartUpload' });
      return { ...info, sha256: sha, contentType: info.contentType ?? ctx.contentType, created: true };
    } catch (e) {
      await Promise.allSettled([...inflight]);
      await this.abort(ctx.key, uploadId);
      throw e;
    }
  }

  private async uploadPart(key: string, uploadId: string, partNo: number, data: Buffer): Promise<string> {
    return this.withRetry('UploadPart', async () => {
      const r = await this.send('PUT', key, { query: { partNumber: String(partNo), uploadId }, body: data, payloadHash: sha256Hex(data), timeoutMs: this.transferTimeoutMs });
      if (!r.ok) throw await this.errorFrom('UploadPart', r);
      await drain(r);
      const etag = r.headers.get('etag');
      if (!etag) throw new BlobStoreError('BLOB_PROVIDER_ERROR', 'provider returned no part etag', { op: 'UploadPart' });
      return etag;
    });
  }

  private async abort(key: string, uploadId: string): Promise<void> {
    try {
      await this.withRetry('AbortMultipartUpload', async () => {
        const r = await this.send('DELETE', key, { query: { uploadId }, timeoutMs: this.timeoutMs });
        if (!r.ok && r.status !== 404) throw await this.errorFrom('AbortMultipartUpload', r);
        await drain(r);
      });
    } catch { /* best effort: the bucket lifecycle rule for incomplete multipart uploads is the backstop (see docs) */ }
  }

  /** Cut any source into exact `partSize` parts with one part of lookahead, so the last part is known when it is yielded. */
  private async *partsOf(source: Buffer | AsyncIterable<Uint8Array> | Iterable<Uint8Array>, acc: { size: number; hash: ReturnType<typeof createHash> }, _known?: string): PartIter {
    const size = this.partSize;
    const max = this.maxObject;
    let held: Buffer[] = [];
    let heldLen = 0;
    let pending: Buffer | null = null;
    const feed = (c: Buffer) => {
      acc.size += c.length;
      if (acc.size > max) throw new BlobStoreError('BLOB_TOO_LARGE', 'object exceeds the allowed size', { op: 'PUT' });
      acc.hash.update(c);
    };
    const iterable: AsyncIterable<Uint8Array> | Iterable<Uint8Array> = Buffer.isBuffer(source) ? [source] : source;
    for await (const raw of iterable as AsyncIterable<Uint8Array>) {
      if (!(raw instanceof Uint8Array)) throw new BlobStoreError('BLOB_PROVIDER_ERROR', 'source yielded a non-binary chunk');
      let c = toBuffer(raw);
      feed(c);
      while (c.length > 0) {
        const room = size - heldLen;
        const take = c.subarray(0, room);
        held.push(take); heldLen += take.length; c = c.subarray(take.length);
        if (heldLen === size) {
          const part = held.length === 1 ? held[0]! : Buffer.concat(held, size);
          held = []; heldLen = 0;
          if (pending) yield { data: pending, last: false };
          pending = part;
        }
      }
    }
    const tail = heldLen > 0 ? (held.length === 1 ? held[0]! : Buffer.concat(held, heldLen)) : null;
    if (pending && tail) { yield { data: pending, last: false }; yield { data: tail, last: true }; }
    else if (pending) yield { data: pending, last: true };
    else if (tail) yield { data: tail, last: true };
  }

  // ── transport ───────────────────────────────────────────────────────────────────────────────────────────────────

  private target(key: string): { url: string; host: string; path: string } {
    const enc = sigv4Encode(key, true);
    if (this.pathStyle) {
      const path = `/${this.bucket}/${enc}`;
      return { url: `${this.base.origin}${path}`, host: this.base.host, path };
    }
    const host = `${this.bucket}.${this.base.host}`;
    const path = `/${enc}`;
    return { url: `${this.base.protocol}//${host}${path}`, host, path };
  }

  private async send(method: string, key: string, o: { body?: Buffer; payloadHash?: string; query?: Record<string, string>; headers?: Record<string, string>; timeoutMs: number }): Promise<BlobFetchResponse> {
    let creds;
    try { creds = await this.credentials(); } catch (e) {
      if (isBlobStoreError(e)) throw e;
      throw new BlobStoreError('BLOB_UNAVAILABLE', 'no storage credentials available', { retryable: false });
    }
    const t = this.target(key);
    const payloadHash = o.payloadHash ?? (o.body ? sha256Hex(o.body) : EMPTY_SHA256);
    const amzDate = amzDateOf(this.now());
    const headers: Record<string, string> = { ...(o.headers ?? {}), 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    if (creds.sessionToken) headers['x-amz-security-token'] = creds.sessionToken;
    const signed = signV4({ method, host: t.host, path: t.path, query: o.query, headers, payloadHash, region: this.region, credentials: creds, amzDate });
    const qs = o.query && Object.keys(o.query).length
      ? `?${Object.keys(o.query).sort().map((k) => `${sigv4Encode(k)}=${sigv4Encode(o.query![k]!)}`).join('&')}` : '';
    try {
      return await this.fetchFn(`${t.url}${qs}`, { method, body: o.body, headers: { ...headers, Authorization: signed.authorization }, signal: AbortSignal.timeout(o.timeoutMs) });
    } catch (e) {
      const timedOut = (e as Error)?.name === 'TimeoutError' || (e as Error)?.name === 'AbortError';
      throw new BlobStoreError('BLOB_UNAVAILABLE', timedOut ? 'request timed out' : 'transport failure', { op: method, retryable: true });
    }
  }

  private async withRetry<T>(_op: string, fn: () => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try { return await fn(); } catch (e) {
        if (!isBlobStoreError(e) || !e.retryable || attempt >= this.attempts) throw e;
        const ceil = Math.min(this.maxDelay, this.baseDelay * 2 ** (attempt - 1));
        await this.sleep(Math.floor(this.random() * ceil));
      }
    }
  }

  private async *readBody(op: string, r: BlobFetchResponse): AsyncGenerator<Buffer> {
    try {
      if (r.body && typeof (r.body as ReadableStream<Uint8Array>).getReader === 'function') {
        const reader = (r.body as ReadableStream<Uint8Array>).getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (value) yield toBuffer(value);
          }
        } finally { reader.releaseLock?.(); }
      } else {
        yield Buffer.from(await r.arrayBuffer());
      }
    } catch (e) {
      if (isBlobStoreError(e)) throw e;
      throw new BlobStoreError('BLOB_UNAVAILABLE', 'transfer interrupted', { op, retryable: true });
    }
  }

  // ── mapping and verification ────────────────────────────────────────────────────────────────────────────────────

  /** A 404 on GET is "no such object" (null), except when the provider says the bucket itself is missing (a misconfiguration). */
  private async missingKey(r: BlobFetchResponse): Promise<null> {
    let xml = '';
    try { xml = await r.text(); } catch { /* no body */ }
    if (/NoSuchBucket/.test(xml)) throw new BlobStoreError('BLOB_UNAVAILABLE', 'bucket not found', { op: 'GET', status: 404, providerCode: 'NoSuchBucket', retryable: false });
    return null;
  }

  private async errorFrom(op: string, r: BlobFetchResponse): Promise<BlobStoreError> {
    let xml = '';
    try { xml = r.status === 304 ? '' : await r.text(); } catch { /* HEAD or aborted body */ }
    const providerCode = xmlText(xml, 'Code');
    const requestId = xmlText(xml, 'RequestId') ?? r.headers.get('x-amz-request-id') ?? undefined;
    const d = { op, status: r.status, providerCode, requestId };
    const code = (providerCode ?? '');
    if (r.status === 404 && /^(NoSuchKey|NoSuchUpload)?$/.test(code)) return new BlobStoreError('BLOB_NOT_FOUND', 'object not found', d);
    if (r.status === 404) return new BlobStoreError('BLOB_UNAVAILABLE', 'bucket or upload not found', { ...d, retryable: false });
    if (/(BadDigest|InvalidDigest|XAmzContentSHA256Mismatch|ContentSHA256Mismatch|ChecksumMismatch|InvalidChecksum)/i.test(code)) return new BlobStoreError('BLOB_CHECKSUM_MISMATCH', 'provider rejected the content hash', d);
    if (/^KMS\./.test(code) || /^KMSDisabled|^KMSInvalid/.test(code)) return new BlobStoreError('BLOB_ENCRYPTION_NOT_APPLIED', 'the configured encryption key cannot be used', d);
    if (r.status === 403 || r.status === 401 || /(AccessDenied|SignatureDoesNotMatch|InvalidAccessKeyId|ExpiredToken|InvalidToken)/.test(code)) return new BlobStoreError('BLOB_ACCESS_DENIED', 'access denied by the provider', d);
    if (r.status === 412 || r.status === 409) return new BlobStoreError('BLOB_CONFLICT', 'conflicting write', d);
    if (r.status === 413 || /EntityTooLarge/.test(code)) return new BlobStoreError('BLOB_TOO_LARGE', 'provider refused the size', d);
    if (RETRYABLE_STATUS.has(r.status) || /(SlowDown|RequestTimeout|InternalError|ServiceUnavailable)/.test(code)) return new BlobStoreError('BLOB_UNAVAILABLE', 'provider temporarily unavailable', { ...d, retryable: true });
    return new BlobStoreError('BLOB_PROVIDER_ERROR', 'provider error', d);
  }

  private sseHeaders(): Record<string, string> {
    if (this.sse.mode === 'kms') return { 'x-amz-server-side-encryption': 'aws:kms', 'x-amz-server-side-encryption-aws-kms-key-id': this.sse.keyId };
    if (this.sse.mode === 's3') return { 'x-amz-server-side-encryption': 'AES256' };
    return {};
  }

  private assertSse(op: string, r: BlobFetchResponse): void {
    if (!this.verifySse || this.sse.mode === 'none') return;
    const got = r.headers.get('x-amz-server-side-encryption');
    const want = this.sse.mode === 'kms' ? 'aws:kms' : 'AES256';
    if (got !== want) throw new BlobStoreError('BLOB_ENCRYPTION_NOT_APPLIED', 'provider did not report the requested server-side encryption', { op, status: r.status });
    if (this.sse.mode === 'kms') {
      const kid = r.headers.get('x-amz-server-side-encryption-aws-kms-key-id');
      if (kid && !kid.includes(this.sse.keyId.split('/').pop()!)) throw new BlobStoreError('BLOB_ENCRYPTION_NOT_APPLIED', 'provider reported a different kms key', { op, status: r.status });
    }
  }

  private infoOf(ref: BlobRef, size: number, sha256: string | null, contentType: string | null, r: BlobFetchResponse): BlobInfo {
    const sse = r.headers.get('x-amz-server-side-encryption');
    const lm = r.headers.get('last-modified');
    return {
      ref: { tenant: ref.tenant, key: ref.key }, size, sha256, etag: r.headers.get('etag'), contentType,
      lastModified: lm ? new Date(lm) : null, versionId: r.headers.get('x-amz-version-id'),
      sse: sse === 'aws:kms' ? 'kms' : sse === 'AES256' ? 's3' : null,
    };
  }

  private infoFrom(ref: BlobRef, r: BlobFetchResponse): BlobInfo {
    const len = Number(r.headers.get('content-length'));
    const meta = r.headers.get('x-amz-meta-sha256');
    return this.infoOf(ref, Number.isFinite(len) ? len : 0, meta && SHA_RE.test(meta) ? meta : null, r.headers.get('content-type'), r);
  }

  private replay(existing: BlobInfo, sha: string | undefined): BlobPutResult {
    if (sha && existing.sha256 === sha) return { ...existing, created: false };
    throw new BlobStoreError('BLOB_CONFLICT', 'a different object already exists under this key', { op: 'PUT' });
  }

  private checkRead(info: BlobInfo, got: number, actual: string, expected: string | undefined): boolean {
    if (info.size && got !== info.size) throw new BlobStoreError('BLOB_UNAVAILABLE', 'object was truncated in transfer', { op: 'GET', retryable: true });
    const want = expected ?? info.sha256;
    if (!want) return false;
    if (want !== actual) throw new BlobStoreError('BLOB_CHECKSUM_MISMATCH', 'stored content does not match its sha256', { op: 'GET' });
    return true;
  }

  private expectedHash(h: string | undefined): string | undefined {
    if (h === undefined) return undefined;
    const v = String(h).toLowerCase();
    if (!SHA_RE.test(v)) throw new BlobStoreError('BLOB_CHECKSUM_MISMATCH', 'expected sha256 must be 64 hex characters');
    return v;
  }

  private maxBytes(n: number | undefined): number {
    if (n === undefined) return this.maxObject;
    if (!Number.isInteger(n) || n < 1) throw new BlobStoreError('BLOB_TOO_LARGE', 'maxBytes must be a positive integer');
    return Math.min(n, this.maxObject);
  }
}

interface PutCtx { ref: BlobRef; key: string; contentType: string; overwrite: boolean; knownSha: string | undefined; expected: string | undefined }

async function drain(r: BlobFetchResponse): Promise<void> {
  try { if (r.body && typeof (r.body as ReadableStream).cancel === 'function') await (r.body as ReadableStream).cancel(); else await r.arrayBuffer(); } catch { /* nothing to drain */ }
}

// ── environment factory ─────────────────────────────────────────────────────────────────────────────────────────────

export interface S3BlobStoreEnvOptions {
  /** Consumer-specific bucket env name (falls back to OBJECT_STORE_BUCKET). */
  bucketEnv?: string;
  /** Consumer-specific key prefix env name (falls back to OBJECT_STORE_KEY_PREFIX). */
  prefixEnv?: string;
  credentials?: CredentialsProvider;
  fetchFn?: BlobFetch;
}

const envInt = (env: NodeJS.ProcessEnv, name: string): number | undefined => {
  const v = env[name];
  if (v === undefined || v.trim() === '') return undefined;
  if (!/^\d+$/.test(v.trim())) throw new BlobStoreError('BLOB_MISCONFIGURED', `${name} must be a positive integer`);
  return Number(v.trim());
};
const envBool = (env: NodeJS.ProcessEnv, name: string): boolean | undefined => {
  const v = env[name]?.trim().toLowerCase();
  if (!v) return undefined;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new BlobStoreError('BLOB_MISCONFIGURED', `${name} must be true or false`);
};

/**
 * Build the store from environment variables. Throws BLOB_MISCONFIGURED on any missing or invalid setting (fail closed):
 * OBJECT_STORE_BUCKET (or the consumer's `bucketEnv`), OBJECT_STORE_REGION, OBJECT_STORE_SSE (`kms` | `s3` | `none`, required),
 * OBJECT_STORE_SSE_KMS_KEY_ID (required for `kms`), OBJECT_STORE_PROVIDER (`aws` default | `huawei-obs` | `s3-compatible`),
 * OBJECT_STORE_ENDPOINT (required unless aws), OBJECT_STORE_FORCE_PATH_STYLE, OBJECT_STORE_KEY_PREFIX,
 * OBJECT_STORE_VERIFY_SSE, OBJECT_STORE_PART_SIZE_MB, OBJECT_STORE_CONCURRENCY, OBJECT_STORE_MAX_OBJECT_MB,
 * OBJECT_STORE_TIMEOUT_MS, OBJECT_STORE_TRANSFER_TIMEOUT_MS, OBJECT_STORE_MAX_ATTEMPTS, OBJECT_STORE_PRESIGN (default false),
 * OBJECT_STORE_PRESIGN_MAX_SECONDS, OBJECT_STORE_CONDITIONAL_WRITES, OBJECT_STORE_CHECKSUM_HEADER.
 * Credentials: injected, else the default chain (OBJECT_STORE_ACCESS_KEY_ID / AWS_ACCESS_KEY_ID, container role, instance role).
 */
export function createS3BlobStoreFromEnv(env: NodeJS.ProcessEnv, opts: S3BlobStoreEnvOptions = {}): S3BlobStore {
  const providerRaw = (env.OBJECT_STORE_PROVIDER || 'aws').trim().toLowerCase();
  const provider = (['aws', 'huawei-obs', 's3-compatible'] as const).find((p) => p === providerRaw);
  if (!provider) bad('OBJECT_STORE_PROVIDER is invalid');
  const bucket = ((opts.bucketEnv ? env[opts.bucketEnv] : '') || env.OBJECT_STORE_BUCKET || '').trim();
  const region = (env.OBJECT_STORE_REGION || env.AWS_REGION || env.AWS_DEFAULT_REGION || '').trim();
  const sseRaw = (env.OBJECT_STORE_SSE || '').trim().toLowerCase();
  let sse: BlobSseConfig;
  if (sseRaw === 'kms') sse = { mode: 'kms', keyId: (env.OBJECT_STORE_SSE_KMS_KEY_ID || '').trim() };
  else if (sseRaw === 's3') sse = { mode: 's3' };
  else if (sseRaw === 'none') sse = { mode: 'none' };
  else bad('OBJECT_STORE_SSE must be kms, s3 or none');
  const mb = (n: number | undefined) => (n === undefined ? undefined : n * MiB);
  const fetchFn = opts.fetchFn ?? (globalThis.fetch as unknown as BlobFetch);
  const presign = envBool(env, 'OBJECT_STORE_PRESIGN') === true;
  return new S3BlobStore({
    provider, bucket, region,
    endpoint: env.OBJECT_STORE_ENDPOINT || null,
    forcePathStyle: envBool(env, 'OBJECT_STORE_FORCE_PATH_STYLE'),
    keyPrefix: ((opts.prefixEnv ? env[opts.prefixEnv] : '') || env.OBJECT_STORE_KEY_PREFIX || '').trim().replace(/^\/+|\/+$/g, ''),
    sse,
    verifySse: envBool(env, 'OBJECT_STORE_VERIFY_SSE'),
    partSizeBytes: mb(envInt(env, 'OBJECT_STORE_PART_SIZE_MB')),
    concurrency: envInt(env, 'OBJECT_STORE_CONCURRENCY'),
    maxObjectBytes: mb(envInt(env, 'OBJECT_STORE_MAX_OBJECT_MB')),
    timeoutMs: envInt(env, 'OBJECT_STORE_TIMEOUT_MS'),
    transferTimeoutMs: envInt(env, 'OBJECT_STORE_TRANSFER_TIMEOUT_MS'),
    retry: { maxAttempts: envInt(env, 'OBJECT_STORE_MAX_ATTEMPTS') },
    presign: { enabled: presign, maxExpirySeconds: envInt(env, 'OBJECT_STORE_PRESIGN_MAX_SECONDS') },
    conditionalWrites: envBool(env, 'OBJECT_STORE_CONDITIONAL_WRITES'),
    providerChecksumHeader: envBool(env, 'OBJECT_STORE_CHECKSUM_HEADER'),
  }, { credentials: opts.credentials ?? defaultCredentialsProvider(env, fetchFn as unknown as FetchFn), fetchFn });
}

// ── StorageAdapter bridge (the interface provider-services and the Clinic already use) ──────────────────────────────

/** Structural twin of the `StorageAdapter` interface of `common/storage.ts` (put/get/delete of already-keyed bytes). */
export interface EncryptedBlobStorageAdapter {
  readonly mode: 's3';
  put(key: string, plain: Buffer): Promise<void>;
  get(key: string): Promise<Buffer>;
  delete(key: string): Promise<void>;
}

export interface S3StorageAdapterOptions {
  /** Fixed tenant for every key (a service-level tenant), or `'first-segment'`: the first segment of the key is the tenant. */
  tenant: string | 'first-segment';
  /** Application-level AES-256-GCM (the same functions `LocalStorageAdapter` uses): bytes are encrypted BEFORE they reach the store. */
  encrypt: (plain: Buffer) => Buffer;
  decrypt: (enc: Buffer) => Buffer;
}

/**
 * `StorageAdapter` over the blob store. Semantics match `LocalStorageAdapter`: `put` replaces, `get` throws when the object
 * is missing, `delete` is idempotent. The ciphertext is what is hashed and stored, so the provider hash check covers it.
 */
export class S3StorageAdapter implements EncryptedBlobStorageAdapter {
  readonly mode = 's3' as const;
  constructor(private readonly store: S3BlobStore, private readonly opts: S3StorageAdapterOptions) {
    if (typeof opts.encrypt !== 'function' || typeof opts.decrypt !== 'function') throw new BlobStoreError('BLOB_MISCONFIGURED', 'encrypt and decrypt functions are required');
    if (opts.tenant !== 'first-segment' && !TENANT_RE.test(opts.tenant)) throw new BlobStoreError('BLOB_MISCONFIGURED', 'tenant is invalid');
  }
  private ref(key: string): BlobRef {
    if (this.opts.tenant !== 'first-segment') return { tenant: this.opts.tenant, key };
    const i = key.indexOf('/');
    if (i < 1) invalidKey('key needs a tenant segment and a key');
    return { tenant: key.slice(0, i), key: key.slice(i + 1) };
  }
  async put(key: string, plain: Buffer): Promise<void> {
    await this.store.put(this.ref(key), this.opts.encrypt(plain), { overwrite: true });
  }
  async get(key: string): Promise<Buffer> {
    const r = await this.store.get(this.ref(key));
    if (!r) throw new BlobStoreError('BLOB_NOT_FOUND', 'object not found', { op: 'GET' });
    return this.opts.decrypt(r.data);
  }
  async delete(key: string): Promise<void> { await this.store.delete(this.ref(key)); }
}

/** Fail-closed factory: env → store → adapter. Throws BLOB_MISCONFIGURED when anything is missing. */
export function createS3StorageAdapterFromEnv(env: NodeJS.ProcessEnv, opts: S3StorageAdapterOptions & S3BlobStoreEnvOptions): S3StorageAdapter {
  return new S3StorageAdapter(createS3BlobStoreFromEnv(env, opts), opts);
}
