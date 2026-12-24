import { LocalStorageAdapter } from '../../../common/storage';
import { MisconfiguredStorageAdapter, storageAdapter } from './storage-adapter';
import { S3StorageAdapter } from './s3-blob-store';

const complete = { STORAGE_MODE: 's3', OBJECT_STORE_BUCKET: 'kiorly-blobs-test', OBJECT_STORE_REGION: 'eu-central-1', OBJECT_STORE_SSE: 'kms', OBJECT_STORE_SSE_KMS_KEY_ID: 'alias/kiorly-test' };

describe('storageAdapter (drop-in with an S3 backend)', () => {
  it('defaults to the local adapter', () => {
    expect(storageAdapter({} as NodeJS.ProcessEnv)).toBeInstanceOf(LocalStorageAdapter);
    expect(storageAdapter({ STORAGE_MODE: 'local' } as NodeJS.ProcessEnv)).toBeInstanceOf(LocalStorageAdapter);
  });
  it('s3 mode without OBJECT_STORE_* fails closed on every call, naming the missing setting, never falling back to local disk', async () => {
    const a = storageAdapter({ STORAGE_MODE: 's3' } as NodeJS.ProcessEnv);
    expect(a).toBeInstanceOf(MisconfiguredStorageAdapter);
    expect(a.mode).toBe('s3');
    await expect(a.put('applicant/d1/x', Buffer.from('x'))).rejects.toThrow(/NEEDS_HUMAN: object storage \(S3 \+ KMS\) not configured: OBJECT_STORE_SSE must be kms, s3 or none/);
    await expect(a.get('applicant/d1/x')).rejects.toThrow(/NEEDS_HUMAN/);
    await expect(a.delete('applicant/d1/x')).rejects.toThrow(/NEEDS_HUMAN/);
  });
  it('s3 mode without an explicit OBJECT_STORE_SSE choice stays unconfigured', () => {
    const { OBJECT_STORE_SSE: _s, OBJECT_STORE_SSE_KMS_KEY_ID: _k, ...rest } = complete;
    expect(storageAdapter(rest as NodeJS.ProcessEnv)).toBeInstanceOf(MisconfiguredStorageAdapter);
  });
  it('s3 mode with a complete configuration returns the S3 adapter', () => {
    const a = storageAdapter(complete as NodeJS.ProcessEnv);
    expect(a).toBeInstanceOf(S3StorageAdapter);
    expect(a.mode).toBe('s3');
  });
  it('a misconfiguration reason never contains a secret', () => {
    const a = storageAdapter({ ...complete, OBJECT_STORE_SECRET_ACCESS_KEY: 'topsecret', OBJECT_STORE_CONCURRENCY: 'x' } as NodeJS.ProcessEnv) as MisconfiguredStorageAdapter;
    expect(a.reason).not.toContain('topsecret');
  });
});
