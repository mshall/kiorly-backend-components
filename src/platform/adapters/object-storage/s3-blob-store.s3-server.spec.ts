/**
 * Real round-trips against a local S3-compatible server (W368). Not part of `test:unit`; run with `npm run test:s3-server`.
 *
 *   S3_TEST_ENDPOINT=http://127.0.0.1:<port>  S3_TEST_ACCESS_KEY=…  S3_TEST_SECRET_KEY=…  [S3_TEST_BUCKET]  [S3_TEST_REGION]
 *   [S3_TEST_SSE=s3|kms:<key id>|none]   (default none; SSE needs a server with an encryption backend)
 *
 * Skipped (not failed) when S3_TEST_ENDPOINT is unset. Synthetic bytes only; the bucket is created and emptied by the test.
 */
import { createHash, randomBytes } from 'node:crypto';
import {
  amzDateOf, EMPTY_SHA256, S3CompatibleObjectStore, signV4, type FetchFn,
} from './object-store.port';
import { isBlobStoreError, S3BlobStore, S3StorageAdapter, type BlobFetch, type BlobRef, type BlobSseConfig } from './s3-blob-store';

const endpoint = process.env.S3_TEST_ENDPOINT;
const accessKeyId = process.env.S3_TEST_ACCESS_KEY ?? '';
const secretAccessKey = process.env.S3_TEST_SECRET_KEY ?? '';
const bucket = process.env.S3_TEST_BUCKET ?? 'w368-blob-store-test';
const region = process.env.S3_TEST_REGION ?? 'us-east-1';
const sseEnv = process.env.S3_TEST_SSE ?? 'none';
const sse: BlobSseConfig = sseEnv === 's3' ? { mode: 's3' } : sseEnv.startsWith('kms:') ? { mode: 'kms', keyId: sseEnv.slice(4) } : { mode: 'none' };
const MiB = 1024 * 1024;
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');
const creds = async () => ({ accessKeyId, secretAccessKey });
const code = async (p: Promise<unknown>) => p.then(() => 'no error', (e) => (isBlobStoreError(e) ? e.code : `other:${(e as Error).message}`));

const suite = endpoint ? describe : describe.skip;

suite(`S3 blob store against a real S3-compatible server (${endpoint ?? 'skipped'}, sse=${sseEnv})`, () => {
  const fetchFn = globalThis.fetch as unknown as BlobFetch;
  const mk = (over: Partial<ConstructorParameters<typeof S3BlobStore>[0]> = {}, runtime: Partial<ConstructorParameters<typeof S3BlobStore>[1]> = {}) => new S3BlobStore(
    { provider: 's3-compatible', bucket, region, endpoint: endpoint!, forcePathStyle: true, sse, partSizeBytes: 5 * MiB, concurrency: 3, ...over },
    { credentials: creds, fetchFn, ...runtime },
  );
  const raw = (method: string, path: string, query: Record<string, string> = {}, body?: Buffer, headers: Record<string, string> = {}) => {
    const u = new URL(endpoint!);
    const payloadHash = body ? sha(body) : EMPTY_SHA256;
    const amzDate = amzDateOf(new Date());
    const h = { ...headers, 'x-amz-content-sha256': payloadHash, 'x-amz-date': amzDate };
    const s = signV4({ method, host: u.host, path, query, headers: h, payloadHash, region, credentials: { accessKeyId, secretAccessKey }, amzDate });
    const qs = Object.keys(query).length ? `?${Object.entries(query).map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&')}` : '';
    return fetch(`${u.origin}${path}${qs}`, { method, body: body as unknown as BodyInit | undefined, headers: { ...h, Authorization: s.authorization } });
  };
  const lister = new S3CompatibleObjectStore(
    { provider: 's3-compatible', bucket, region, endpoint: endpoint!, forcePathStyle: true }, creds,
    (globalThis.fetch as unknown as FetchFn),
  );
  const ref = (key: string, tenant = 'clinic-a'): BlobRef => ({ tenant, key });
  const run = Date.now().toString(36);

  beforeAll(async () => {
    const r = await raw('PUT', `/${bucket}`);
    if (![200, 409].includes(r.status)) throw new Error(`bucket create failed: ${r.status} ${await r.text()}`);
  });
  afterAll(async () => {
    for (const k of await lister.list('')) await lister.delete(k);
  });

  it('round-trips a small object: put, head, get (verified), idempotent replay, conflict, delete', async () => {
    const s = mk();
    const r = ref(`${run}/small.bin`);
    const d = randomBytes(4096);
    const put = await s.put(r, d, { contentType: 'application/pdf' });
    expect(put).toMatchObject({ created: true, size: 4096, sha256: sha(d) });
    const head = await s.head(r);
    expect(head).toMatchObject({ size: 4096, sha256: sha(d), contentType: 'application/pdf' });
    const got = await s.get(r);
    expect(got!.data.equals(d)).toBe(true);
    expect(got!.verified).toBe(true);
    expect((await s.put(r, d)).created).toBe(false);
    expect(await code(s.put(r, randomBytes(4096)))).toBe('BLOB_CONFLICT');
    expect((await s.get(r))!.data.equals(d)).toBe(true);
    await s.delete(r);
    await s.delete(r);
    expect(await s.get(r)).toBeNull();
    expect(await s.head(r)).toBeNull();
  });

  it('multipart: a 12 MiB buffer is uploaded in parts, stored whole, and verifies end to end', async () => {
    const s = mk();
    const r = ref(`${run}/big-buffer.bin`);
    const d = randomBytes(12 * MiB + 7);
    const put = await s.put(r, d);
    expect(put).toMatchObject({ created: true, size: d.length, sha256: sha(d) });
    const rawGet = Buffer.from(await (await raw('GET', `/${bucket}/${s.storageKey(r)}`)).arrayBuffer());
    expect(sha(rawGet)).toBe(sha(d));
    const got = await s.get(r);
    expect(got!.data.equals(d)).toBe(true);
    expect(got!.info.sha256).toBe(sha(d));
  });

  it('multipart: a 21 MiB async stream with a declared sha256 (no whole-object buffer), concurrency 3', async () => {
    const s = mk();
    const r = ref(`${run}/big-stream.bin`);
    const chunks = Array.from({ length: 21 }, () => randomBytes(MiB));
    const all = Buffer.concat(chunks);
    async function* gen() { for (const c of chunks) yield c; }
    const put = await s.put(r, gen(), { sha256: sha(all) });
    expect(put).toMatchObject({ created: true, size: 21 * MiB, sha256: sha(all) });
    const stream = await s.getStream(r);
    const hash = createHash('sha256');
    for await (const c of stream!.body) hash.update(c);
    expect(hash.digest('hex')).toBe(sha(all));
  });

  it('a stream with the WRONG declared sha256 is rejected, aborted and leaves nothing stored or pending', async () => {
    const s = mk();
    const r = ref(`${run}/wrong-sum.bin`);
    async function* gen() { yield randomBytes(6 * MiB); yield randomBytes(MiB); }
    expect(await code(s.put(r, gen(), { sha256: sha(Buffer.from('not these bytes')) }))).toBe('BLOB_CHECKSUM_MISMATCH');
    expect(await s.head(r)).toBeNull();
    const pending = await (await raw('GET', `/${bucket}`, { uploads: '', prefix: s.storageKey(r) })).text();
    expect(pending).not.toContain('<Upload>');
  });

  it('a buffer with the WRONG expected sha256 is rejected before any byte is sent', async () => {
    const s = mk();
    expect(await code(s.put(ref(`${run}/wrong-buf.bin`), Buffer.from('abc'), { sha256: sha(Buffer.from('xyz')) }))).toBe('BLOB_CHECKSUM_MISMATCH');
    expect(await s.head(ref(`${run}/wrong-buf.bin`))).toBeNull();
  });

  it('bytes altered in flight are rejected by the server through the signed payload hash', async () => {
    const tamper: BlobFetch = (url, init) => fetchFn(url, init && init.body && (init.method === 'PUT') ? { ...init, body: Buffer.from(init.body as Buffer).fill(0x41) } : init);
    const s = mk({}, { fetchFn: tamper });
    const r = ref(`${run}/tampered.bin`);
    expect(await code(s.put(r, randomBytes(2048)))).toBe('BLOB_CHECKSUM_MISMATCH');
    expect(await mk().head(r)).toBeNull();
  });

  it('corruption on the read path is detected (stored sha256 vs received bytes)', async () => {
    const r = ref(`${run}/corrupt-read.bin`);
    await mk().put(r, randomBytes(8192));
    const flip: BlobFetch = async (url, init) => {
      const res = await fetchFn(url, init);
      if ((init?.method ?? 'GET') !== 'GET' || !res.ok) return res;
      const b = Buffer.from(await res.arrayBuffer());
      b[0] = b[0]! ^ 1;
      return new Response(b as unknown as BodyInit, { status: res.status, headers: { 'content-length': String(b.length), 'x-amz-meta-sha256': res.headers.get('x-amz-meta-sha256') ?? '' } }) as unknown as Awaited<ReturnType<BlobFetch>>;
    };
    expect(await code(mk({}, { fetchFn: flip }).get(r))).toBe('BLOB_CHECKSUM_MISMATCH');
  });

  it('two concurrent writers with different bytes: exactly one wins, the other gets BLOB_CONFLICT; the same bytes are both fine', async () => {
    const s = mk();
    const r = ref(`${run}/race.bin`);
    const [a, b] = [randomBytes(1000), randomBytes(1000)];
    const res = await Promise.allSettled([s.put(r, a), s.put(r, b)]);
    const won = res.filter((x) => x.status === 'fulfilled');
    const lost = res.filter((x) => x.status === 'rejected') as PromiseRejectedResult[];
    expect(won).toHaveLength(1);
    expect(lost).toHaveLength(1);
    expect((lost[0]!.reason as { code: string }).code).toBe('BLOB_CONFLICT');
    const stored = (await s.get(r))!.data;
    expect([sha(a), sha(b)]).toContain(sha(stored));
    const r2 = ref(`${run}/race-same.bin`);
    const d = randomBytes(1000);
    const same = await Promise.all([s.put(r2, d), s.put(r2, d)]);
    expect(same.filter((x) => x.created)).toHaveLength(1);
  });

  it('tenant-prefix isolation: provider keys carry the tenant, other tenants see nothing, nothing escapes the prefix', async () => {
    const s = mk({ keyPrefix: 'iso-test' });
    const d = randomBytes(64);
    await s.put({ tenant: 'tenant-a', key: `${run}/shared-name.bin` }, d);
    expect(await s.get({ tenant: 'tenant-b', key: `${run}/shared-name.bin` })).toBeNull();
    expect(await s.head({ tenant: 'tenant-b', key: `${run}/shared-name.bin` })).toBeNull();
    await s.put({ tenant: 'tenant-b', key: `${run}/shared-name.bin` }, randomBytes(64));
    const keys = (await lister.list('iso-test/')).filter((k) => k.includes(run));
    expect(keys.sort()).toEqual([`iso-test/tenants/tenant-a/${run}/shared-name.bin`, `iso-test/tenants/tenant-b/${run}/shared-name.bin`]);
    expect((await s.get({ tenant: 'tenant-a', key: `${run}/shared-name.bin` }))!.data.equals(d)).toBe(true);
    for (const key of ['../tenant-a/x', 'a/../../x', '/etc/passwd', 'a//b']) expect(await code(s.get({ tenant: 'tenant-b', key }))).toBe('BLOB_INVALID_KEY');
  });

  it('StorageAdapter bridge round-trips encrypted bytes (put replaces, get decrypts, delete is idempotent)', async () => {
    const xor = (b: Buffer) => Buffer.from(b.map((x) => x ^ 0x5a));
    const a = new S3StorageAdapter(mk({ keyPrefix: 'bridge' }), { tenant: 'first-segment', encrypt: xor, decrypt: xor });
    const key = `tenant-z/${run}/applicant-doc.bin`;
    const plain = Buffer.from('synthetic applicant document');
    await a.put(key, plain);
    await a.put(key, plain);
    expect((await a.get(key)).equals(plain)).toBe(true);
    const stored = Buffer.from(await (await raw('GET', `/${bucket}/bridge/tenants/tenant-z/${run}/applicant-doc.bin`)).arrayBuffer());
    expect(stored.equals(plain)).toBe(false);
    expect(stored.equals(xor(plain))).toBe(true);
    await a.delete(key);
    await a.delete(key);
    await expect(a.get(key)).rejects.toMatchObject({ code: 'BLOB_NOT_FOUND' });
  });

  it('wrong credentials map to BLOB_ACCESS_DENIED (and are never echoed)', async () => {
    const s = mk({}, { credentials: async () => ({ accessKeyId: 'WRONGKEY', secretAccessKey: 'wrong-secret-value' }) });
    const e = await s.get(ref(`${run}/x.bin`)).catch((x) => x);
    expect(e.code).toBe('BLOB_ACCESS_DENIED');
    expect(`${e.message}${JSON.stringify(e.detail)}`).not.toMatch(/wrong-secret-value|WRONGKEY/);
  });

  it('a missing bucket is a non-retryable unavailable error, not a "not found" object', async () => {
    const e = await mk({ bucket: 'w368-no-such-bucket' }).get(ref('x.bin')).catch((x) => x);
    expect(e.code).toBe('BLOB_UNAVAILABLE');
    expect(e.retryable).toBe(false);
  });

  it('presigned GET is OFF by default and works (signature accepted by the server) when enabled', async () => {
    const r = ref(`${run}/presign.bin`);
    const d = randomBytes(512);
    await mk().put(r, d);
    expect(await code(mk().presignGet(r))).toBe('BLOB_PRESIGN_DISABLED');
    const on = mk({ presign: { enabled: true, maxExpirySeconds: 60 } });
    const { url } = await on.presignGet(r, 30);
    const res = await fetch(url);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(d)).toBe(true);
    expect((await fetch(url.replace(/X-Amz-Signature=[0-9a-f]{8}/, 'X-Amz-Signature=00000000'))).status).toBe(403);
  });

  (sse.mode === 'none' ? it.skip : it)(`server-side encryption ${sseEnv} is applied and reported`, async () => {
    const s = mk();
    const r = ref(`${run}/sse.bin`);
    const put = await s.put(r, randomBytes(1024));
    expect(put.sse).toBe(sse.mode);
    expect((await s.head(r))!.sse).toBe(sse.mode);
  });
});
