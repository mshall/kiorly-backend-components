import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createObjectStoreFromEnv, defaultCredentialsProvider, EMPTY_SHA256, LocalFsObjectStore, ObjectStoreUnavailableError,
  S3CompatibleObjectStore, sigv4Encode, signV4, type FetchFn,
} from './object-store.port';
import { fakeS3 } from './fake-s3.testutil';

const creds = async () => ({ accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'secret' });

describe('object storage port (CLOSE-027)', () => {
  it('SigV4 matches the published AWS S3 GET example', () => {
    const r = signV4({
      method: 'GET', host: 'examplebucket.s3.amazonaws.com', path: '/test.txt',
      headers: { range: 'bytes=0-9', 'x-amz-content-sha256': EMPTY_SHA256, 'x-amz-date': '20130524T000000Z' },
      payloadHash: EMPTY_SHA256, region: 'us-east-1', amzDate: '20130524T000000Z',
      credentials: { accessKeyId: 'AKIAIOSFODNN7EXAMPLE', secretAccessKey: 'wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY' },
    });
    expect(r.signedHeaders).toBe('host;range;x-amz-content-sha256;x-amz-date');
    expect(r.signature).toBe('f0e8bdb87c964420e857bd35b5d6ed310bd44f0170aba48dd91039c6036bdb41');
  });

  it('encodes keys per RFC 3986 and keeps path slashes', () => {
    expect(sigv4Encode("a b/c!'()*", true)).toBe('a%20b/c%21%27%28%29%2A');
  });

  it('S3 store round-trips put/get/exists/list/delete across two replicas sharing one bucket', async () => {
    const s3 = fakeS3();
    const cfg = { provider: 'aws' as const, bucket: s3.bucket, region: 'eu-central-1' };
    const a = new S3CompatibleObjectStore(cfg, creds, s3.fetchFn);
    const b = new S3CompatibleObjectStore(cfg, creds, s3.fetchFn);
    await a.put('control-center/exports/x.body', Buffer.from('hello'));
    expect((await b.get('control-center/exports/x.body'))?.toString()).toBe('hello');
    expect(await b.exists('control-center/exports/x.body')).toBe(true);
    expect(await b.list('control-center/exports/')).toEqual(['control-center/exports/x.body']);
    await b.delete('control-center/exports/x.body');
    expect(await a.exists('control-center/exports/x.body')).toBe(false);
    expect(await a.get('control-center/exports/x.body')).toBeNull();
  });

  it('Huawei OBS / S3-compatible needs an explicit https endpoint and supports path style', async () => {
    expect(() => new S3CompatibleObjectStore({ provider: 'huawei-obs', bucket: 'kx-cairo', region: 'af-north-1' }, creds, fakeS3().fetchFn))
      .toThrow(ObjectStoreUnavailableError);
    expect(() => new S3CompatibleObjectStore({ provider: 'huawei-obs', bucket: 'kx-cairo', region: 'af-north-1', endpoint: 'http://obs.example' }, creds, fakeS3().fetchFn))
      .toThrow(/https/);
    const s3 = fakeS3({ bucket: 'kx-cairo' });
    const obs = new S3CompatibleObjectStore({ provider: 'huawei-obs', bucket: 'kx-cairo', region: 'af-north-1', endpoint: 'https://obs.af-north-1.example', forcePathStyle: true }, creds, s3.fetchFn);
    await obs.put('k/one', Buffer.from('1'));
    expect(s3.objects.has('k/one')).toBe(true);
    expect(obs.provider).toBe('huawei-obs');
  });

  it('fails closed: transport outage and HTTP errors throw ObjectStoreUnavailableError (never a silent null)', async () => {
    const s3 = fakeS3();
    const store = new S3CompatibleObjectStore({ provider: 'aws', bucket: s3.bucket, region: 'eu-central-1' }, creds, s3.fetchFn);
    s3.state.down = true;
    await expect(store.put('a/b', Buffer.from('x'))).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
    await expect(store.get('a/b')).rejects.toBeInstanceOf(ObjectStoreUnavailableError);
    const denied: FetchFn = async () => ({ status: 403, ok: false, text: async () => '', arrayBuffer: async () => new ArrayBuffer(0), headers: { get: () => null } });
    const store2 = new S3CompatibleObjectStore({ provider: 'aws', bucket: s3.bucket, region: 'eu-central-1' }, creds, denied);
    await expect(store2.exists('a/b')).rejects.toThrow(/HEAD HTTP 403/);
  });

  it('factory: s3 mode without bucket or region refuses to build (no memory fallback)', () => {
    expect(() => createObjectStoreFromEnv({ STORAGE_MODE: 's3' }, { localDir: '/tmp/x' })).toThrow(ObjectStoreUnavailableError);
    expect(() => createObjectStoreFromEnv({ STORAGE_MODE: 's3', S3_UPLOAD_BUCKET: 'kx-test-uploads' }, { localDir: '/tmp/x' })).toThrow(/region/);
    const s = createObjectStoreFromEnv({ STORAGE_MODE: 's3', S3_UPLOAD_BUCKET: 'kx-test-uploads', AWS_REGION: 'eu-central-1' }, { localDir: '/tmp/x' }, fakeS3().fetchFn);
    expect([s.mode, s.provider]).toEqual(['s3', 'aws']);
    expect(createObjectStoreFromEnv({ CONTROL_CENTER_EXPORT_STORAGE: 'local', STORAGE_MODE: 's3' }, { localDir: '/tmp/x', modeEnv: 'CONTROL_CENTER_EXPORT_STORAGE' }).mode).toBe('local');
  });

  it('credentials: static env keys, then the container role endpoint with its token', async () => {
    expect(await defaultCredentialsProvider({ OBJECT_STORE_ACCESS_KEY_ID: 'AK', OBJECT_STORE_SECRET_ACCESS_KEY: 'SK' }, fakeS3().fetchFn)())
      .toMatchObject({ accessKeyId: 'AK', secretAccessKey: 'SK' });
    const seen: string[] = [];
    const fetchFn: FetchFn = async (url, init) => {
      seen.push(`${url}|${init?.headers?.Authorization ?? ''}`);
      return { status: 200, ok: true, text: async () => JSON.stringify({ AccessKeyId: 'ASIA', SecretAccessKey: 'S', Token: 'T', Expiration: new Date(Date.now() + 3600_000).toISOString() }), arrayBuffer: async () => new ArrayBuffer(0), headers: { get: () => null } };
    };
    const p = defaultCredentialsProvider({ AWS_CONTAINER_CREDENTIALS_FULL_URI: 'http://127.0.0.1:9/creds', AWS_CONTAINER_AUTHORIZATION_TOKEN: 'tok' }, fetchFn);
    expect(await p()).toMatchObject({ accessKeyId: 'ASIA', sessionToken: 'T' });
    await p();
    expect(seen).toEqual(['http://127.0.0.1:9/creds|tok']);
  });

  describe('local backend', () => {
    let dir: string;
    beforeEach(() => { dir = mkdtempSync(join(tmpdir(), 'kx-os-')); });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    it('round-trips and lists by prefix; rejects traversal', async () => {
      const s = new LocalFsObjectStore(dir);
      await s.put('p/a/1', Buffer.from('1'));
      await s.put('p/b/2', Buffer.from('2'));
      expect(await s.list('p/a/')).toEqual(['p/a/1']);
      expect((await s.get('p/b/2'))?.toString()).toBe('2');
      expect(await s.get('p/none')).toBeNull();
      await expect(s.put('../escape', Buffer.from('x'))).rejects.toThrow(/invalid object key/);
    });
  });
});
