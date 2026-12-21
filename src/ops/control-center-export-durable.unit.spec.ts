import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearDurableExportArtifactsForTests,
  deleteDurableExportArtifact,
  durableExportStorageEnabled,
  exportArtifactStorageKey,
  exportObjectStore,
  ExportStorageUnavailableError,
  exportStorageMode,
  readDurableExportArtifact,
  setExportObjectStoreForTests,
  writeDurableExportArtifact,
} from './control-center-export-durable';
import {
  clearExportArtifactsForTests,
  exportExpiresAt,
  exportSizeClass,
  forgetExportArtifactCacheForTests,
  getExportArtifact,
  newExportId,
  putExportArtifact,
  revokeExportArtifact,
  revokeExportArtifactsForActor,
} from './control-center-export-ttl';
import { S3CompatibleObjectStore } from '../platform/platform-public';
import { fakeS3 } from '../platform/adapters/object-storage/fake-s3.testutil';

const art = (body = 'x\n', actor = 'ops_1') => {
  const createdAt = new Date();
  return {
    id: newExportId(), scope: 'leads', actor, filename: 'x.csv', contentType: 'text/csv', body, rows: 1,
    byteLength: Buffer.byteLength(body, 'utf8'), sizeClass: exportSizeClass(Buffer.byteLength(body, 'utf8')), truncated: false,
    markets: ['EG'], createdAt, expiresAt: exportExpiresAt(createdAt),
  };
};

describe('Control Center durable export storage', () => {
  const prev = { dir: process.env.STORAGE_LOCAL_DIR, mode: process.env.STORAGE_MODE, cc: process.env.CONTROL_CENTER_EXPORT_STORAGE };
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'kx-cc-export-dur-'));
    process.env.STORAGE_LOCAL_DIR = tmpRoot;
    process.env.STORAGE_MODE = 'local';
    delete process.env.CONTROL_CENTER_EXPORT_STORAGE;
    setExportObjectStoreForTests(null);
    await clearDurableExportArtifactsForTests();
  });

  afterEach(() => {
    setExportObjectStoreForTests(null);
    for (const [k, v] of [['STORAGE_LOCAL_DIR', prev.dir], ['STORAGE_MODE', prev.mode], ['CONTROL_CENTER_EXPORT_STORAGE', prev.cc]] as const) {
      if (v === undefined) delete process.env[k]; else process.env[k] = v;
    }
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('writes encrypted body + metadata under the shared object-store prefix and reads it back', async () => {
    expect(durableExportStorageEnabled()).toBe(true);
    const body = 'phone_hash,market\nSYN,EG\n';
    const a = art(body);
    const meta = await writeDurableExportArtifact(a);
    expect(meta.storageKey).toBe(exportArtifactStorageKey(a.id));
    expect(existsSync(join(tmpRoot, `${meta.storageKey}.body`))).toBe(true);
    expect(existsSync(join(tmpRoot, `${meta.storageKey}.meta.json`))).toBe(true);
    const cipher = readFileSync(join(tmpRoot, `${meta.storageKey}.body`));
    expect(cipher.includes(Buffer.from('phone_hash'))).toBe(false);
    expect(readFileSync(join(tmpRoot, `${meta.storageKey}.meta.json`)).includes(Buffer.from('ops_1'))).toBe(false);
    const roundTrip = await readDurableExportArtifact(a.id);
    expect(roundTrip?.body).toBe(body);
    expect(roundTrip?.markets).toEqual(['EG']);
  });

  it('rejects unsafe artifact ids for storage keys', () => {
    expect(() => exportArtifactStorageKey('../etc/passwd')).toThrow(/invalid/);
  });

  it('deleteDurableExportArtifact removes both meta and body', async () => {
    const a = art();
    await writeDurableExportArtifact(a);
    expect(await deleteDurableExportArtifact(a.id)).toBe(true);
    expect(await readDurableExportArtifact(a.id)).toBeNull();
  });

  describe('STORAGE_MODE=s3 (CLOSE-027)', () => {
    it('is never memory-only: s3 mode without a bucket fails closed with 503 EXPORT_STORAGE_UNAVAILABLE', async () => {
      process.env.STORAGE_MODE = 's3';
      const saved = { b: process.env.S3_UPLOAD_BUCKET, o: process.env.OBJECT_STORE_BUCKET, c: process.env.CONTROL_CENTER_EXPORT_S3_BUCKET };
      delete process.env.S3_UPLOAD_BUCKET; delete process.env.OBJECT_STORE_BUCKET; delete process.env.CONTROL_CENTER_EXPORT_S3_BUCKET;
      try {
        expect(exportStorageMode()).toBe('s3');
        expect(() => exportObjectStore()).toThrow(ExportStorageUnavailableError);
        const err = await putExportArtifact({ scope: 'leads', actor: 'ops_1', filename: 'x.csv', contentType: 'text/csv', body: 'x', rows: 1, truncated: false, markets: ['EG'] })
          .catch((e: unknown) => e);
        expect(err).toBeInstanceOf(ExportStorageUnavailableError);
        expect((err as ExportStorageUnavailableError).getStatus()).toBe(503);
        expect((err as ExportStorageUnavailableError).code).toBe('EXPORT_STORAGE_UNAVAILABLE');
      } finally {
        for (const [k, v] of [['S3_UPLOAD_BUCKET', saved.b], ['OBJECT_STORE_BUCKET', saved.o], ['CONTROL_CENTER_EXPORT_S3_BUCKET', saved.c]] as const) {
          if (v !== undefined) process.env[k] = v;
        }
      }
    });

    const s3Store = (s3: ReturnType<typeof fakeS3>) =>
      new S3CompatibleObjectStore({ provider: 'aws', bucket: s3.bucket, region: 'eu-central-1' }, async () => ({ accessKeyId: 'AK', secretAccessKey: 'SK' }), s3.fetchFn);

    it('replica B downloads what replica A generated (shared bucket, L1 miss) and bodies are ciphertext in the bucket', async () => {
      const s3 = fakeS3();
      setExportObjectStoreForTests(s3Store(s3)); // replica A
      const a = await putExportArtifact({ scope: 'reporting:executive', actor: 'ops_1', filename: 'r.csv', contentType: 'text/csv', body: 'key\nSYN-VALUE\n', rows: 1, truncated: false, markets: ['EG'] });
      const bodyObj = s3.objects.get(`control-center/exports/${a.id}.body`)!;
      expect(bodyObj.includes(Buffer.from('SYN-VALUE'))).toBe(false);
      forgetExportArtifactCacheForTests(); // replica B has an empty L1
      setExportObjectStoreForTests(s3Store(s3));
      expect((await getExportArtifact(a.id))?.body).toBe('key\nSYN-VALUE\n');
    });

    it('a revoke on replica A invalidates replica B\'s warm L1 entry (no stale download)', async () => {
      const s3 = fakeS3();
      setExportObjectStoreForTests(s3Store(s3));
      const a = await putExportArtifact({ scope: 'leads', actor: 'ops_1', filename: 'r.csv', contentType: 'text/csv', body: 'x\n', rows: 1, truncated: false, markets: ['EG'] });
      expect(await getExportArtifact(a.id)).not.toBeNull(); // warm L1 on "this" replica
      // replica A deletes the durable body directly (its own process)
      await s3Store(s3).delete(`control-center/exports/${a.id}.body`);
      expect(await getExportArtifact(a.id)).toBeNull();
    });

    it('offboarding drops every body of the actor through the actor index, across replicas and restarts', async () => {
      const s3 = fakeS3();
      setExportObjectStoreForTests(s3Store(s3));
      const mk = (actor: string) => putExportArtifact({ scope: 'leads', actor, filename: 'r.csv', contentType: 'text/csv', body: `${actor}\n`, rows: 1, truncated: false, markets: ['EG'] });
      const [x1, x2, y] = [await mk('gone'), await mk('gone'), await mk('stays')];
      forgetExportArtifactCacheForTests(); // restart: nothing in L1
      expect(await revokeExportArtifactsForActor('gone')).toBe(2);
      expect(await getExportArtifact(x1.id)).toBeNull();
      expect(await getExportArtifact(x2.id)).toBeNull();
      expect((await getExportArtifact(y.id))?.actor).toBe('stays');
      expect([...s3.objects.keys()].filter((k) => k.includes('/by-actor/')).length).toBe(1);
    });

    it('a store outage during download throws (fail closed), it does not serve a cached body', async () => {
      const s3 = fakeS3();
      setExportObjectStoreForTests(s3Store(s3));
      const a = await putExportArtifact({ scope: 'leads', actor: 'ops_1', filename: 'r.csv', contentType: 'text/csv', body: 'x\n', rows: 1, truncated: false, markets: ['EG'] });
      s3.state.down = true;
      await expect(getExportArtifact(a.id)).rejects.toBeInstanceOf(ExportStorageUnavailableError);
      await expect(revokeExportArtifact(a.id)).rejects.toBeInstanceOf(ExportStorageUnavailableError);
      s3.state.down = false;
      await clearExportArtifactsForTests();
      expect(s3.objects.size).toBe(0);
    });
  });
});
