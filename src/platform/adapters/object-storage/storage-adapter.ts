/**
 * Drop-in `storageAdapter()` with a real S3 backend (W368). Same contract as `common/storage.ts` (`StorageAdapter`: put/get/delete of
 * application-encrypted bytes), so a consumer that today does
 *
 *   import { STORAGE, storageAdapter } from '@kiorly/platform/common/storage';
 *
 * changes one import to take the S3-capable factory (`STORAGE` and the `StorageAdapter` type stay where they are):
 *
 *   import { STORAGE } from '@kiorly/platform/common/storage';
 *   import { platform } from '@kiorly/platform';            // or '@kiorly/platform/platform/platform-public'
 *   { provide: STORAGE, useFactory: platform.storageAdapter }
 *
 * It lives here and not in `common/storage.ts` because `common` must not import `platform` (cycle gate).
 */
import { cfg } from '../../../common/config';
import { decryptBytes, encryptBytes } from '../../../common/crypto';
import { LocalStorageAdapter, type StorageAdapter } from '../../../common/storage';
import { BlobStoreError, createS3StorageAdapterFromEnv } from './s3-blob-store';

/** STORAGE_MODE=s3 with an unusable configuration: every call throws (fail closed, never a local fallback). `reason` carries no secret. */
export class MisconfiguredStorageAdapter implements StorageAdapter {
  readonly mode = 's3' as const;
  constructor(readonly reason: string) {}
  private fail(): never { throw new Error(`NEEDS_HUMAN: object storage (S3 + KMS) not configured: ${this.reason}`); }
  async put(): Promise<never> { return this.fail(); }
  async get(): Promise<never> { return this.fail(); }
  async delete(): Promise<never> { return this.fail(); }
}

/**
 * STORAGE_MODE (default `local`):
 *  - `local`: `LocalStorageAdapter` (files under STORAGE_LOCAL_DIR), unchanged.
 *  - `s3`: the S3-compatible blob store configured from OBJECT_STORE_* (see docs/S3_BLOB_STORE.md). Bytes are encrypted with the
 *    application key BEFORE they reach the provider, on top of server-side encryption. The first path segment of a key is the tenant
 *    namespace: `applicant/<draft>/<doc>` is stored as `<OBJECT_STORE_KEY_PREFIX>/tenants/applicant/<draft>/<doc>`; a key outside the
 *    closed key alphabet is refused (BLOB_INVALID_KEY). Incomplete configuration returns `MisconfiguredStorageAdapter`.
 */
export function storageAdapter(env: NodeJS.ProcessEnv = process.env): StorageAdapter {
  if ((env === process.env ? cfg().storageMode : (env.STORAGE_MODE ?? 'local').trim().toLowerCase()) !== 's3') return new LocalStorageAdapter();
  try {
    return createS3StorageAdapterFromEnv(env, { tenant: 'first-segment', encrypt: encryptBytes, decrypt: decryptBytes });
  } catch (e) {
    if (e instanceof BlobStoreError && e.code === 'BLOB_MISCONFIGURED') return new MisconfiguredStorageAdapter(e.reason);
    throw e;
  }
}
