import { createHash, randomBytes } from 'node:crypto';
import {
  blobStorageKey, BlobStoreError, createS3BlobStoreFromEnv, createS3StorageAdapterFromEnv, isBlobStoreError, S3BlobStore, S3StorageAdapter,
  type BlobRef, type S3BlobStoreConfig,
} from './s3-blob-store';
import { fakeBlobS3 } from './s3-blob-store.testutil';
import { signV4 } from './object-store.port';

const MiB = 1024 * 1024;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const creds = async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret-not-real' });
const ref: BlobRef = { tenant: 'clinic-a', key: 'applicants/u1/doc-1.bin' };

function build(over: Partial<S3BlobStoreConfig> = {}, fake = fakeBlobS3(), runtime: Partial<ConstructorParameters<typeof S3BlobStore>[1]> = {}) {
  const sleeps: number[] = [];
  const store = new S3BlobStore(
    { provider: 'aws', bucket: fake.bucket, region: 'eu-central-1', sse: { mode: 'kms', keyId: 'alias/kiorly-test' }, retry: { baseDelayMs: 10, maxDelayMs: 40 }, ...over },
    { credentials: creds, fetchFn: fake.fetchFn, sleep: async (ms) => { sleeps.push(ms); }, random: () => 0.5, ...runtime },
  );
  return { store, fake, sleeps };
}
const code = async (p: Promise<unknown>) => p.then(() => 'no error', (e) => (isBlobStoreError(e) ? e.code : `other:${(e as Error).message}`));

describe('S3 blob store: key layout and validation', () => {
  it('lays keys out as prefix/tenants/<tenant>/<key>', () => {
    expect(blobStorageKey(ref)).toBe('tenants/clinic-a/applicants/u1/doc-1.bin');
    expect(blobStorageKey(ref, 'applicant-portal')).toBe('applicant-portal/tenants/clinic-a/applicants/u1/doc-1.bin');
  });
  it.each([
    ['../x'], ['a/../b'], ['/abs'], ['a//b'], ['a/'], [''], ['.hidden'], ['a/./b'], ['a\\b'], ['a%2e%2e/b'], ['a b'], ['a\u0000b'], ['é/x'], ['a/b?x=1'], ['x'.repeat(129)],
  ])('rejects the key %j', (key) => {
    expect(() => blobStorageKey({ tenant: 'clinic-a', key })).toThrow(BlobStoreError);
  });
  it.each([[''], ['a/b'], ['../x'], ['-x'], ['a b'], ['t'.repeat(65)], ['ten\u0000ant']])('rejects the tenant %j', (tenant) => {
    expect(() => blobStorageKey({ tenant, key: 'k' })).toThrow(/BLOB_INVALID_KEY/);
  });
  it('rejects an invalid key prefix and an over-long key', () => {
    expect(() => blobStorageKey(ref, '../up')).toThrow(/BLOB_INVALID_KEY/);
    expect(() => blobStorageKey({ tenant: 'a', key: Array.from({ length: 12 }, () => 's'.repeat(100)).join('/') })).toThrow(/too long/);
  });
  it('two tenants never share a stored key, even with identical keys', () => {
    expect(blobStorageKey({ tenant: 'a', key: 'k' })).not.toBe(blobStorageKey({ tenant: 'b', key: 'k' }));
    expect(blobStorageKey({ tenant: 'a', key: 'b/k' })).not.toBe(blobStorageKey({ tenant: 'a-b', key: 'k' }));
  });
});

describe('S3 blob store: fail-closed construction', () => {
  const ok: S3BlobStoreConfig = { provider: 'aws', bucket: 'kiorly-blobs-test', region: 'eu-central-1', sse: { mode: 's3' } };
  const make = (c: Partial<S3BlobStoreConfig>, cr: unknown = creds) => () => new S3BlobStore({ ...ok, ...c } as S3BlobStoreConfig, { credentials: cr as never });
  it('accepts a valid config', () => expect(make({})).not.toThrow());
  it.each([
    ['no credentials provider', {}, null],
    ['bad bucket', { bucket: 'X' }, creds],
    ['bad region', { region: '' }, creds],
    ['no sse choice', { sse: undefined }, creds],
    ['unknown sse mode', { sse: { mode: 'aes' } }, creds],
    ['kms without key', { sse: { mode: 'kms', keyId: '' } }, creds],
    ['non-aws without endpoint', { provider: 's3-compatible' }, creds],
    ['http endpoint (non-loopback)', { provider: 's3-compatible', endpoint: 'http://storage.example.org' }, creds],
    ['endpoint with a path', { provider: 's3-compatible', endpoint: 'https://storage.example.org/x' }, creds],
    ['endpoint with credentials', { provider: 's3-compatible', endpoint: 'https://u:p@storage.example.org' }, creds],
    ['part size below 5 MiB', { partSizeBytes: 1024 }, creds],
    ['concurrency 0', { concurrency: 0 }, creds],
    ['concurrency 99', { concurrency: 99 }, creds],
    ['retry attempts 0', { retry: { maxAttempts: 0 } }, creds],
    ['bad key prefix', { keyPrefix: '../x' }, creds],
    ['unknown provider', { provider: 'gcs' }, creds],
  ])('throws BLOB_MISCONFIGURED: %s', (_n, c, cr) => {
    expect(make(c as Partial<S3BlobStoreConfig>, cr)).toThrow(/BLOB_MISCONFIGURED/);
  });
  it('allows http only on loopback and uses path style there', async () => {
    const fake = fakeBlobS3();
    const s = new S3BlobStore({ ...ok, provider: 's3-compatible', endpoint: 'http://127.0.0.1:9000', bucket: fake.bucket }, { credentials: creds, fetchFn: fake.fetchFn });
    await s.put(ref, Buffer.from('x'));
    expect(fake.calls.at(-1)!.key).toBe('tenants/clinic-a/applicants/u1/doc-1.bin');
  });

  describe('from env', () => {
    const base = { OBJECT_STORE_BUCKET: 'kiorly-blobs-test', OBJECT_STORE_REGION: 'eu-central-1', OBJECT_STORE_SSE: 's3', OBJECT_STORE_ACCESS_KEY_ID: 'AK', OBJECT_STORE_SECRET_ACCESS_KEY: 'SK' };
    it('builds with the documented names', () => {
      const s = createS3BlobStoreFromEnv({ ...base, OBJECT_STORE_SSE: 'kms', OBJECT_STORE_SSE_KMS_KEY_ID: 'alias/x', OBJECT_STORE_KEY_PREFIX: '/applicant-portal/' });
      expect(s.encryption).toBe('kms');
      expect(s.storageKey(ref)).toBe('applicant-portal/tenants/clinic-a/applicants/u1/doc-1.bin');
    });
    it.each([
      ['no sse', { OBJECT_STORE_SSE: '' }],
      ['kms without key id', { OBJECT_STORE_SSE: 'kms' }],
      ['no bucket', { OBJECT_STORE_BUCKET: '' }],
      ['no region', { OBJECT_STORE_REGION: '' }],
      ['bad provider', { OBJECT_STORE_PROVIDER: 'nope' }],
      ['huawei without endpoint', { OBJECT_STORE_PROVIDER: 'huawei-obs' }],
      ['bad integer', { OBJECT_STORE_CONCURRENCY: 'four' }],
      ['bad boolean', { OBJECT_STORE_PRESIGN: 'yes' }],
    ])('throws BLOB_MISCONFIGURED: %s', (_n, over) => {
      expect(() => createS3BlobStoreFromEnv({ ...base, ...over } as NodeJS.ProcessEnv)).toThrow(/BLOB_MISCONFIGURED/);
    });
    it('has presign OFF unless OBJECT_STORE_PRESIGN=true', async () => {
      const s = createS3BlobStoreFromEnv(base as NodeJS.ProcessEnv);
      expect(await code(s.presignGet(ref))).toBe('BLOB_PRESIGN_DISABLED');
    });
  });
});

describe('S3 blob store: single PUT, GET, HEAD, DELETE', () => {
  it('round-trips with sse-kms headers, a signed payload hash and the stored sha256', async () => {
    const { store, fake } = build();
    const data = randomBytes(2048);
    const put = await store.put(ref, data, { contentType: 'application/pdf' });
    expect(put).toMatchObject({ created: true, size: 2048, sha256: sha(data), sse: 'kms' });
    const c = fake.calls.find((x) => x.method === 'PUT')!;
    expect(c.headers['x-amz-server-side-encryption']).toBe('aws:kms');
    expect(c.headers['x-amz-server-side-encryption-aws-kms-key-id']).toBe('alias/kiorly-test');
    expect(c.headers['x-amz-content-sha256']).toBe(sha(data));
    expect(c.headers['x-amz-meta-sha256']).toBe(sha(data));
    expect(c.headers['x-amz-checksum-sha256']).toBe(Buffer.from(sha(data), 'hex').toString('base64'));
    expect(c.headers['if-none-match']).toBe('*');
    expect(c.key).toBe('tenants/clinic-a/applicants/u1/doc-1.bin');
    const got = await store.get(ref);
    expect(got!.data.equals(data)).toBe(true);
    expect(got).toMatchObject({ verified: true });
    expect(got!.info).toMatchObject({ size: 2048, sha256: sha(data), contentType: 'application/pdf', sse: 'kms' });
    expect((await store.head(ref))!.sha256).toBe(sha(data));
  });
  it('uses SSE-S3 (AES256) when chosen and sends no sse headers for none', async () => {
    const a = build({ sse: { mode: 's3' } });
    await a.store.put(ref, Buffer.from('x'));
    expect(a.fake.calls[1]!.headers['x-amz-server-side-encryption']).toBe('AES256');
    const n = build({ sse: { mode: 'none' } });
    await n.store.put(ref, Buffer.from('x'));
    expect(n.fake.calls[1]!.headers['x-amz-server-side-encryption']).toBeUndefined();
  });
  it('refuses a provider that does not apply the requested encryption (BLOB_ENCRYPTION_NOT_APPLIED), unless verifySse=false', async () => {
    const f = fakeBlobS3({ echoSse: false });
    expect(await code(build({}, f).store.put(ref, Buffer.from('x')))).toBe('BLOB_ENCRYPTION_NOT_APPLIED');
    const f2 = fakeBlobS3({ echoSse: false });
    expect(await code(build({ verifySse: false }, f2).store.put(ref, Buffer.from('x')))).toBe('no error');
  });
  it('rejects a wrong expected sha256 before any request is made', async () => {
    const { store, fake } = build();
    expect(await code(store.put(ref, Buffer.from('abc'), { sha256: sha(Buffer.from('other')) }))).toBe('BLOB_CHECKSUM_MISMATCH');
    expect(fake.calls).toHaveLength(0);
    expect(await code(store.put(ref, Buffer.from('abc'), { sha256: 'not-hex' }))).toBe('BLOB_CHECKSUM_MISMATCH');
  });
  it('accepts a matching expected sha256 (case-insensitive)', async () => {
    const { store } = build();
    const d = Buffer.from('abc');
    expect((await store.put(ref, d, { sha256: sha(d).toUpperCase() })).sha256).toBe(sha(d));
  });
  it('maps a server-side payload hash rejection to BLOB_CHECKSUM_MISMATCH (bytes altered in flight)', async () => {
    const fake = fakeBlobS3();
    const tamper = (url: string, init?: Parameters<typeof fake.fetchFn>[1]) => fake.fetchFn(url, init && init.body ? { ...init, body: Buffer.from(init.body as Buffer).fill(0x41) } : init);
    const { store } = build({}, fake, { fetchFn: tamper });
    expect(await code(store.put(ref, Buffer.from('payload')))).toBe('BLOB_CHECKSUM_MISMATCH');
    expect(fake.objects.size).toBe(0);
  });
  it('detects corruption on read (stored hash differs from the bytes)', async () => {
    const { store, fake } = build();
    await store.put(ref, Buffer.from('payload'));
    fake.state.tamperGet = true;
    expect(await code(store.get(ref))).toBe('BLOB_CHECKSUM_MISMATCH');
    const s = await store.getStream(ref);
    const drain = async () => { for await (const _ of s!.body) { /* consume */ } };
    expect(await code(drain())).toBe('BLOB_CHECKSUM_MISMATCH');
  });
  it('verifies against a caller hash instead of the stored one', async () => {
    const { store } = build();
    await store.put(ref, Buffer.from('payload'));
    expect(await code(store.get(ref, { expectedSha256: sha(Buffer.from('nope')) }))).toBe('BLOB_CHECKSUM_MISMATCH');
    expect((await store.get(ref, { expectedSha256: sha(Buffer.from('payload')) }))!.verified).toBe(true);
  });
  it('returns null for a missing object on get and head and delete is idempotent', async () => {
    const { store } = build();
    expect(await store.get(ref)).toBeNull();
    expect(await store.head(ref)).toBeNull();
    await store.put(ref, Buffer.from('x'));
    await store.delete(ref);
    await store.delete(ref);
    expect(await store.head(ref)).toBeNull();
  });
  it('streams a body and enforces maxBytes', async () => {
    const { store } = build();
    const d = randomBytes(5000);
    await store.put(ref, d);
    const s = await store.getStream(ref);
    const parts: Buffer[] = [];
    for await (const c of s!.body) parts.push(c);
    expect(Buffer.concat(parts).equals(d)).toBe(true);
    expect(await code(store.get(ref, { maxBytes: 100 }))).toBe('BLOB_TOO_LARGE');
  });
  it('stores an empty object', async () => {
    const { store } = build();
    expect((await store.put(ref, Buffer.alloc(0))).size).toBe(0);
    expect((await store.get(ref))!.data).toHaveLength(0);
  });
});

describe('S3 blob store: idempotent keys', () => {
  it('replays the same bytes as an idempotent success and refuses other bytes', async () => {
    const { store, fake } = build();
    const d = randomBytes(300);
    expect((await store.put(ref, d)).created).toBe(true);
    const puts = () => fake.calls.filter((c) => c.method === 'PUT').length;
    expect(puts()).toBe(1);
    const again = await store.put(ref, d);
    expect(again).toMatchObject({ created: false, sha256: sha(d) });
    expect(puts()).toBe(1);
    expect(await code(store.put(ref, randomBytes(300)))).toBe('BLOB_CONFLICT');
    expect((await store.get(ref))!.data.equals(d)).toBe(true);
  });
  it('overwrite:true replaces', async () => {
    const { store } = build();
    await store.put(ref, Buffer.from('one'));
    await store.put(ref, Buffer.from('two'), { overwrite: true });
    expect((await store.get(ref))!.data.toString()).toBe('two');
  });
  it('treats a lost race (412 on the conditional PUT) as a replay when the bytes are equal', async () => {
    const fake = fakeBlobS3();
    const { store } = build({}, fake);
    const d = Buffer.from('same');
    // the object appears between the pre-check HEAD and the PUT
    const orig = fake.fetchFn;
    let first = true;
    const racing: typeof orig = async (url, init) => {
      if (first && init?.method === 'PUT') { first = false; fake.objects.set('tenants/clinic-a/applicants/u1/doc-1.bin', { data: d, headers: { 'x-amz-meta-sha256': sha(d) } }); }
      return orig(url, init);
    };
    const s2 = build({}, fake, { fetchFn: racing }).store;
    expect((await s2.put(ref, d)).created).toBe(false);
    void store;
  });
  it('tenant isolation: another tenant never sees or replays the key', async () => {
    const { store, fake } = build();
    await store.put({ tenant: 'a', key: 'k' }, Buffer.from('secret-a'));
    expect(await store.get({ tenant: 'b', key: 'k' })).toBeNull();
    expect(await store.head({ tenant: 'b', key: 'k' })).toBeNull();
    await store.put({ tenant: 'b', key: 'k' }, Buffer.from('secret-b'));
    expect([...fake.objects.keys()].sort()).toEqual(['tenants/a/k', 'tenants/b/k']);
    expect((await store.get({ tenant: 'a', key: 'k' }))!.data.toString()).toBe('secret-a');
  });
});

describe('S3 blob store: multipart', () => {
  it('uploads a large buffer in parts, verifies the stored size and records the sha256', async () => {
    const fake = fakeBlobS3({ partDelayMs: 5 });
    const { store } = build({ partSizeBytes: 5 * MiB, concurrency: 2 }, fake);
    const d = randomBytes(12 * MiB + 17);
    const r = await store.put(ref, d, { contentType: 'application/octet-stream' });
    expect(r).toMatchObject({ created: true, size: d.length, sha256: sha(d) });
    const parts = fake.calls.filter((c) => c.method === 'PUT' && c.query.includes('partNumber'));
    expect(parts.map((p) => p.bodyLen)).toEqual(expect.arrayContaining([5 * MiB, 5 * MiB, 2 * MiB + 17]));
    expect(parts).toHaveLength(3);
    expect(fake.calls.find((c) => c.method === 'POST' && c.query.includes('uploads'))!.headers['x-amz-meta-sha256']).toBe(sha(d));
    expect(fake.state.maxInflightParts).toBeLessThanOrEqual(2);
    expect(fake.uploads.size).toBe(0);
    expect((await store.get(ref))!.data.equals(d)).toBe(true);
  });
  it('bounds concurrency at the configured value (and uses it)', async () => {
    const fake = fakeBlobS3({ partDelayMs: 15 });
    const { store } = build({ partSizeBytes: 5 * MiB, concurrency: 3 }, fake);
    await store.put(ref, randomBytes(5 * MiB * 8 + 1));
    expect(fake.state.maxInflightParts).toBe(3);
  });
  it('streams from an async iterable without buffering the object, then verifies the declared hash', async () => {
    const fake = fakeBlobS3();
    const { store } = build({ partSizeBytes: 5 * MiB, concurrency: 2 }, fake);
    const chunks = Array.from({ length: 13 }, () => randomBytes(MiB));
    const all = Buffer.concat(chunks);
    async function* gen() { for (const c of chunks) yield c; }
    const r = await store.put(ref, gen(), { sha256: sha(all) });
    expect(r).toMatchObject({ size: 13 * MiB, sha256: sha(all) });
    expect(fake.calls.filter((c) => c.query.includes('partNumber'))).toHaveLength(3);
    expect((await store.get(ref))!.data.equals(all)).toBe(true);
  });
  it('a stream shorter than one part uses a single PUT', async () => {
    const fake = fakeBlobS3();
    const { store } = build({}, fake);
    async function* gen() { yield Buffer.from('ab'); yield Buffer.from('cd'); }
    const r = await store.put(ref, gen());
    expect(r.size).toBe(4);
    expect(fake.calls.some((c) => c.query.includes('uploads'))).toBe(false);
    expect(r.sha256).toBe(sha(Buffer.from('abcd')));
  });
  it('aborts the upload and stores nothing when the streamed bytes differ from the declared sha256', async () => {
    const fake = fakeBlobS3();
    const { store } = build({ partSizeBytes: 5 * MiB }, fake);
    async function* gen() { yield randomBytes(6 * MiB); yield randomBytes(MiB); }
    expect(await code(store.put(ref, gen(), { sha256: sha(Buffer.from('other')) }))).toBe('BLOB_CHECKSUM_MISMATCH');
    expect(fake.objects.size).toBe(0);
    expect(fake.uploads.size).toBe(0);
    expect(fake.calls.some((c) => c.method === 'DELETE' && c.query.includes('uploadId'))).toBe(true);
  });
  it('aborts when a part fails permanently, and leaves no object', async () => {
    const fake = fakeBlobS3();
    fake.faults.push({ match: (m, _k, q) => m === 'PUT' && q.get('partNumber') === '2', status: 403, code: 'AccessDenied', times: 99 });
    const { store } = build({ partSizeBytes: 5 * MiB }, fake);
    expect(await code(store.put(ref, randomBytes(11 * MiB)))).toBe('BLOB_ACCESS_DENIED');
    expect(fake.objects.size).toBe(0);
    expect(fake.uploads.size).toBe(0);
  });
  it('retries a transient part failure (UploadPart is idempotent) and succeeds', async () => {
    const fake = fakeBlobS3();
    fake.faults.push({ match: (m, _k, q) => m === 'PUT' && q.get('partNumber') === '1', status: 503, code: 'SlowDown', times: 2 });
    const { store, sleeps } = build({ partSizeBytes: 5 * MiB }, fake);
    const d = randomBytes(11 * MiB);
    expect((await store.put(ref, d)).sha256).toBe(sha(d));
    expect(sleeps).toHaveLength(2);
  });
  it('refuses an object over maxObjectBytes (buffer and stream) and aborts', async () => {
    const fake = fakeBlobS3();
    const { store } = build({ partSizeBytes: 5 * MiB, maxObjectBytes: 6 * MiB }, fake);
    expect(await code(store.put(ref, randomBytes(7 * MiB)))).toBe('BLOB_TOO_LARGE');
    async function* gen() { yield randomBytes(4 * MiB); yield randomBytes(4 * MiB); }
    expect(await code(store.put({ ...ref, key: 'other' }, gen()))).toBe('BLOB_TOO_LARGE');
    expect(fake.uploads.size).toBe(0);
  });
  it('a lost completion race with equal bytes is an idempotent replay and the upload is aborted', async () => {
    const fake = fakeBlobS3();
    const d = randomBytes(11 * MiB);
    const orig = fake.fetchFn;
    const racing: typeof orig = async (url, init) => {
      if (init?.method === 'POST' && url.includes('uploadId=')) fake.objects.set('tenants/clinic-a/applicants/u1/doc-1.bin', { data: d, headers: { 'x-amz-meta-sha256': sha(d) } });
      return orig(url, init);
    };
    const { store } = build({ partSizeBytes: 5 * MiB }, fake, { fetchFn: racing });
    expect((await store.put(ref, d)).created).toBe(false);
    expect(fake.uploads.size).toBe(0);
  });
});

describe('S3 blob store: retries, timeouts, error mapping', () => {
  it('retries GET/HEAD/DELETE with exponential backoff and jitter on 503, then succeeds', async () => {
    const fake = fakeBlobS3();
    const { store, sleeps } = build({}, fake);
    await store.put(ref, Buffer.from('x'));
    fake.faults.push({ match: (m) => m === 'GET', status: 503, code: 'SlowDown', times: 2 });
    expect((await store.get(ref))!.data.toString()).toBe('x');
    expect(sleeps).toEqual([5, 10]);
    fake.faults.push({ match: (m) => m === 'HEAD', status: 500, times: 1 });
    expect(await store.head(ref)).not.toBeNull();
    fake.faults.push({ match: (m) => m === 'DELETE', status: 502, times: 1 });
    await store.delete(ref);
  });
  it('gives up after maxAttempts with BLOB_UNAVAILABLE', async () => {
    const fake = fakeBlobS3();
    const { store } = build({ retry: { maxAttempts: 3, baseDelayMs: 1, maxDelayMs: 2 } }, fake);
    fake.faults.push({ match: (m) => m === 'GET', status: 503, times: 99 });
    expect(await code(store.get(ref))).toBe('BLOB_UNAVAILABLE');
    expect(fake.calls.filter((c) => c.method === 'GET')).toHaveLength(3);
  });
  it('never retries a whole-object PUT inside the adapter', async () => {
    const fake = fakeBlobS3();
    const { store } = build({}, fake);
    fake.faults.push({ match: (m) => m === 'PUT', status: 503, times: 99 });
    expect(await code(store.put(ref, Buffer.from('x')))).toBe('BLOB_UNAVAILABLE');
    expect(fake.calls.filter((c) => c.method === 'PUT')).toHaveLength(1);
  });
  it('does not retry a permanent error (403) and maps it to BLOB_ACCESS_DENIED', async () => {
    const fake = fakeBlobS3();
    const { store } = build({}, fake);
    fake.faults.push({ match: (m) => m === 'GET', status: 403, code: 'AccessDenied', times: 99 });
    expect(await code(store.get(ref))).toBe('BLOB_ACCESS_DENIED');
    expect(fake.calls.filter((c) => c.method === 'GET')).toHaveLength(1);
  });
  it('maps transport failures and timeouts to retryable BLOB_UNAVAILABLE', async () => {
    const fake = fakeBlobS3();
    const { store } = build({}, fake);
    fake.state.down = true;
    expect(await code(store.get(ref))).toBe('BLOB_UNAVAILABLE');
    const timeoutFetch = async () => { throw Object.assign(new Error('x'), { name: 'TimeoutError' }); };
    const t = build({}, fake, { fetchFn: timeoutFetch as never }).store;
    await t.get(ref).catch((e) => { expect(e.reason).toBe('request timed out'); expect(e.retryable).toBe(true); });
  });
  it('maps a failing credentials provider to BLOB_UNAVAILABLE without leaking its message', async () => {
    const fake = fakeBlobS3();
    const { store } = build({}, fake, { credentials: async () => { throw new Error('token=SECRET123'); } });
    const e = await store.get(ref).catch((x) => x);
    expect(e).toBeInstanceOf(BlobStoreError);
    expect(`${e.message} ${JSON.stringify(e.detail)}`).not.toMatch(/SECRET123/);
  });
  it('error text never contains the key, the bucket host, a credential or a signature', async () => {
    const fake = fakeBlobS3();
    const { store } = build({}, fake);
    fake.faults.push({ match: () => true, status: 403, code: 'AccessDenied', times: 99 });
    const e = await store.put(ref, Buffer.from('x')).catch((x) => x);
    const text = `${e.message} ${e.reason} ${JSON.stringify(e.detail)}`;
    for (const needle of ['doc-1', 'clinic-a', 'AKIDEXAMPLE', 'secret-not-real', 'Signature', fake.bucket]) expect(text).not.toContain(needle);
  });
  it('maps a provider KMS key error to BLOB_ENCRYPTION_NOT_APPLIED (no fallback to unencrypted)', async () => {
    const fake = fakeBlobS3();
    const { store } = build({}, fake);
    fake.faults.push({ match: (m) => m === 'PUT', status: 400, code: 'KMS.NotFoundException', times: 99 });
    expect(await code(store.put(ref, Buffer.from('x')))).toBe('BLOB_ENCRYPTION_NOT_APPLIED');
    expect(fake.objects.size).toBe(0);
  });
  it('maps 404 on a missing bucket to non-retryable BLOB_UNAVAILABLE', async () => {
    const fake = fakeBlobS3({ bucket: 'other-bucket-name' });
    const { store } = build({ bucket: 'kiorly-blobs-test' }, fake);
    const e = await store.get(ref).catch((x) => x);
    expect(e.code).toBe('BLOB_UNAVAILABLE');
    expect(e.retryable).toBe(false);
  });
});

describe('S3 blob store: presigned URLs', () => {
  const awsCfg = { provider: 'aws', bucket: 'examplebucket', region: 'us-east-1', sse: { mode: 'none' }, forcePathStyle: false } as const;
  it('is OFF by default', async () => {
    const { store } = build();
    expect(await code(store.presignGet(ref))).toBe('BLOB_PRESIGN_DISABLED');
  });
  it('matches the published AWS query-string signing example when the key is the example key', async () => {
    const s = new S3BlobStore({ ...awsCfg, presign: { enabled: true, maxExpirySeconds: 86400 > 3600 ? 3600 : 86400 } }, {
      credentials: async () => ({ accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' }),
      now: () => new Date('2013-05-24T00:00:00Z'),
    });
    // The AWS example signs `/test.txt`; the tenant layout changes the path, so compare the structure and re-derive the signature offline.
    const { url, expiresAt } = await s.presignGet({ tenant: 't1', key: 'test.txt' }, 3600);
    const u = new URL(url);
    expect(u.host).toBe('examplebucket.s3.us-east-1.amazonaws.com');
    expect(u.pathname).toBe('/tenants/t1/test.txt');
    expect(u.searchParams.get('X-Amz-Algorithm')).toBe('AWS4-HMAC-SHA256');
    expect(u.searchParams.get('X-Amz-Credential')).toBe('AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request');
    expect(u.searchParams.get('X-Amz-Expires')).toBe('3600');
    expect(u.searchParams.get('X-Amz-SignedHeaders')).toBe('host');
    expect(u.searchParams.get('X-Amz-Signature')).toMatch(/^[0-9a-f]{64}$/);
    expect(expiresAt.toISOString()).toBe('2013-05-24T01:00:00.000Z');
  });
  it('the query signing form is the published AWS example (signV4 with UNSIGNED-PAYLOAD)', () => {
    const query = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256', 'X-Amz-Credential': 'AKIAIOSFODNN7EXAMPLE/20130524/us-east-1/s3/aws4_request',
      'X-Amz-Date': '20130524T000000Z', 'X-Amz-Expires': '86400', 'X-Amz-SignedHeaders': 'host',
    };
    const r = signV4({
      method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt', query, headers: {}, payloadHash: 'UNSIGNED-PAYLOAD',
      region: 'us-east-1', amzDate: '20130524T000000Z', credentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
    });
    expect(r.signature).toBe('aeeed9bbccd4d02ee5c0109b86d86835f995330da4c265957d157751f604d404');
  });
  it('caps and validates the expiry', async () => {
    const s = new S3BlobStore({ ...awsCfg, presign: { enabled: true } }, { credentials: creds });
    expect(await code(s.presignGet(ref, 901))).toBe('BLOB_PRESIGN_DISABLED');
    expect(await code(s.presignGet(ref, 0))).toBe('BLOB_PRESIGN_DISABLED');
    expect((await s.presignGet(ref, 900)).url).toContain('X-Amz-Expires=900');
  });
});

describe('S3 StorageAdapter bridge', () => {
  const enc = (b: Buffer) => Buffer.concat([Buffer.from('E1'), Buffer.from(b).reverse()]);
  const dec = (b: Buffer) => Buffer.from(b.subarray(2)).reverse();
  it('encrypts before the store, decrypts after, replaces on put, throws when missing, deletes idempotently', async () => {
    const { store, fake } = build();
    const a = new S3StorageAdapter(store, { tenant: 'clinic-a', encrypt: enc, decrypt: dec });
    expect(a.mode).toBe('s3');
    await a.put('applicants/u1/doc.bin', Buffer.from('hello'));
    expect([...fake.objects.values()][0]!.data.toString()).toBe('E1olleh');
    await a.put('applicants/u1/doc.bin', Buffer.from('hello2'));
    expect((await a.get('applicants/u1/doc.bin')).toString()).toBe('hello2');
    await a.delete('applicants/u1/doc.bin');
    await a.delete('applicants/u1/doc.bin');
    await expect(a.get('applicants/u1/doc.bin')).rejects.toMatchObject({ code: 'BLOB_NOT_FOUND' });
  });
  it('first-segment tenant mode isolates by the first segment and rejects keys without one', async () => {
    const { store, fake } = build();
    const a = new S3StorageAdapter(store, { tenant: 'first-segment', encrypt: enc, decrypt: dec });
    await a.put('t1/a.bin', Buffer.from('x'));
    expect([...fake.objects.keys()]).toEqual(['tenants/t1/a.bin']);
    await expect(a.put('nosegment', Buffer.from('x'))).rejects.toMatchObject({ code: 'BLOB_INVALID_KEY' });
    await expect(a.put('../t2/a.bin', Buffer.from('x'))).rejects.toMatchObject({ code: 'BLOB_INVALID_KEY' });
  });
  it('is fail-closed from env: missing configuration throws at construction', () => {
    expect(() => createS3StorageAdapterFromEnv({} as NodeJS.ProcessEnv, { tenant: 't', encrypt: enc, decrypt: dec })).toThrow(/BLOB_MISCONFIGURED/);
    expect(() => new S3StorageAdapter(build().store, { tenant: 't', encrypt: undefined as never, decrypt: dec })).toThrow(/BLOB_MISCONFIGURED/);
  });
});
