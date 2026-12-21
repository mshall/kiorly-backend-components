/**
 * Durable CMS DAM object bodies via platform ObjectStore (local | s3-compatible).
 * Public marketing bytes are stored as-is (not vault-encrypted) under control-center/cms-dam/.
 */
import { cfg } from '../common/config';
import { ApiError } from '../common/errors';
import { createObjectStoreFromEnv, objectStoreModeFromEnv, ObjectStoreUnavailableError, type ObjectStore } from '../platform/platform-public';
import { CMS_DAM_BUCKET_ENV, CMS_DAM_STORAGE_ENV } from './control-center-cms-dam';

export class CmsDamStorageUnavailableError extends ApiError {
  constructor(readonly reason: string) {
    super(503, 'CMS_DAM_STORAGE_UNAVAILABLE', 'CMS DAM storage is unavailable; no asset was stored or served', { reason });
    this.name = 'CmsDamStorageUnavailableError';
  }
}

let override: ObjectStore | null = null;
let cached: { sig: string; store: ObjectStore } | null = null;

export function setCmsDamObjectStoreForTests(store: ObjectStore | null): void {
  override = store;
  cached = null;
}

export function cmsDamStorageMode(env: NodeJS.ProcessEnv = process.env): 'local' | 's3' {
  return objectStoreModeFromEnv(env, CMS_DAM_STORAGE_ENV);
}

export function cmsDamObjectStore(env: NodeJS.ProcessEnv = process.env): ObjectStore {
  if (override) return override;
  const sig = [
    cmsDamStorageMode(env), env.OBJECT_STORE_PROVIDER, env[CMS_DAM_BUCKET_ENV], env.OBJECT_STORE_BUCKET, env.S3_UPLOAD_BUCKET,
    env.OBJECT_STORE_REGION, env.AWS_REGION, env.OBJECT_STORE_ENDPOINT, cfg().storageLocalDir,
  ].join('|');
  if (cached?.sig === sig) return cached.store;
  try {
    const store = createObjectStoreFromEnv(env, {
      modeEnv: CMS_DAM_STORAGE_ENV,
      bucketEnv: CMS_DAM_BUCKET_ENV,
      localDir: cfg().storageLocalDir,
    });
    cached = { sig, store };
    return store;
  } catch (e) {
    throw new CmsDamStorageUnavailableError(e instanceof ObjectStoreUnavailableError ? e.reason : 'store configuration invalid');
  }
}

export async function putCmsDamObject(key: string, bytes: Buffer, contentType?: string): Promise<void> {
  const store = cmsDamObjectStore();
  try {
    await store.put(key, bytes, contentType ? { contentType } : undefined);
  } catch (e) {
    if (e instanceof CmsDamStorageUnavailableError) throw e;
    throw new CmsDamStorageUnavailableError(e instanceof ObjectStoreUnavailableError ? e.reason : (e as Error).message.slice(0, 120));
  }
}

export async function getCmsDamObject(key: string): Promise<Buffer | null> {
  const store = cmsDamObjectStore();
  try {
    return await store.get(key);
  } catch (e) {
    if (e instanceof CmsDamStorageUnavailableError) throw e;
    throw new CmsDamStorageUnavailableError(e instanceof ObjectStoreUnavailableError ? e.reason : (e as Error).message.slice(0, 120));
  }
}

export async function deleteCmsDamObject(key: string): Promise<void> {
  const store = cmsDamObjectStore();
  try {
    await store.delete(key);
  } catch (e) {
    if (e instanceof CmsDamStorageUnavailableError) throw e;
    throw new CmsDamStorageUnavailableError(e instanceof ObjectStoreUnavailableError ? e.reason : (e as Error).message.slice(0, 120));
  }
}
