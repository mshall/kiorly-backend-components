# S3-compatible blob store (`@kiorly/platform` 0.10.0, W368)

One production-grade object-storage adapter for every Kiorly service. It speaks the S3 REST protocol with SigV4 (no AWS SDK), so AWS S3, Huawei OBS (Cairo) and any other S3-compatible store differ only by configuration. The public contract has no AWS types.

Source: `src/platform/adapters/object-storage/s3-blob-store.ts` (store, bridge, env factory) and `storage-adapter.ts` (drop-in `storageAdapter()`), re-exported by `platform/platform-public`.

## API

```ts
import { platform } from '@kiorly/platform';        // or '@kiorly/platform/platform/platform-public'
const store = platform.createS3BlobStoreFromEnv(process.env);   // throws BLOB_MISCONFIGURED when anything is missing

const ref = { tenant: 'clinic-a', key: 'applicants/u1/doc-1.bin' };
const put  = await store.put(ref, bufferOrAsyncIterable, { contentType, sha256, overwrite });   // BlobPutResult { created, size, sha256, sse, ... }
const got  = await store.get(ref, { expectedSha256, maxBytes });                                  // { info, data, verified } | null
const strm = await store.getStream(ref);                                                          // { info, body } | null; hash checked when the iterator ends
const head = await store.head(ref);                                                               // BlobInfo | null
await store.delete(ref);                                                                          // idempotent
const { url, expiresAt } = await store.presignGet(ref, 300);                                      // BLOB_PRESIGN_DISABLED unless OBJECT_STORE_PRESIGN=true
```

Errors are `BlobStoreError` with `code` (`BLOB_MISCONFIGURED`, `BLOB_INVALID_KEY`, `BLOB_NOT_FOUND`, `BLOB_CHECKSUM_MISMATCH`, `BLOB_CONFLICT`, `BLOB_TOO_LARGE`, `BLOB_ACCESS_DENIED`, `BLOB_UNAVAILABLE`, `BLOB_PROVIDER_ERROR`, `BLOB_ENCRYPTION_NOT_APPLIED`, `BLOB_PRESIGN_DISABLED`), `retryable`, `status`, `reason` and `detail` (operation, HTTP status, provider error code, request id). A message never contains a credential, a URL, a bucket host or an object key.

## Behaviour

| Topic | Rule |
|---|---|
| Key layout | `<OBJECT_STORE_KEY_PREFIX>/tenants/<tenant>/<key>`. Tenant `[A-Za-z0-9][A-Za-z0-9_-]{0,63}`; key segments `[A-Za-z0-9][A-Za-z0-9._=-]{0,127}` joined by `/`; at most 900 bytes. No `..`, no `.`, no leading, trailing or double slash, no backslash, no `%`, no non-ASCII, so there is no traversal and no encoding ambiguity. Two tenants can never address the same provider key. |
| Integrity | The caller's expected `sha256` is checked before any byte is accepted (buffer: before the request; stream: before completing, the upload is aborted). Every request body is signed with its SHA-256 (`x-amz-content-sha256`) so the server rejects altered bytes; single PUT also sends `x-amz-checksum-sha256`. The whole-object hash is stored as `x-amz-meta-sha256` and verified on every read (a mismatch is `BLOB_CHECKSUM_MISMATCH`). For a stream whose hash is not declared up front the hash is computed and returned, but cannot be stored with the object (S3 metadata is fixed at initiate): persist the returned `sha256` and pass it as `expectedSha256` on read. |
| Large objects | Below `partSize` (default 8 MiB): one PUT. Otherwise multipart, parts of exactly `partSize` (5 MiB to 1 GiB), at most `concurrency` (default 4, max 16) parts in flight and at most `concurrency + 2` parts in memory, at most 10 000 parts, `maxObjectBytes` (default 5 GiB). Any failure or mismatch aborts the upload. |
| Idempotent keys | Keys are immutable by default. The same bytes under the same key: success with `created: false`, nothing written. Other bytes: `BLOB_CONFLICT`. `overwrite: true` replaces. Writes send `If-None-Match: *` (a lost race is resolved by comparing hashes), so two concurrent writers never both win. |
| Encryption | `OBJECT_STORE_SSE` is REQUIRED: `kms` (with `OBJECT_STORE_SSE_KMS_KEY_ID`), `s3` (provider-managed) or `none` (explicitly rely on the bucket default). The provider must echo the applied encryption (`BLOB_ENCRYPTION_NOT_APPLIED` otherwise; `OBJECT_STORE_VERIFY_SSE=false` only for a provider that never echoes it). A provider KMS error (`KMS.*`) is `BLOB_ENCRYPTION_NOT_APPLIED`; there is never a silent unencrypted fallback. The `StorageAdapter` bridge additionally encrypts with the application key (AES-256-GCM) before the bytes leave the process. |
| Retries | Exponential backoff with full jitter (3 attempts, 200 ms base, 5 s cap) on network errors, 408, 429, 5xx and `SlowDown`, only for GET, HEAD, DELETE, UploadPart and Abort. A whole-object PUT, CreateMultipartUpload and Complete are never retried inside the adapter; the caller retries `put()`, which is an idempotent success for the same bytes. 403 and other permanent errors are never retried. |
| Timeouts | `OBJECT_STORE_TIMEOUT_MS` (30 s) for metadata operations, `OBJECT_STORE_TRANSFER_TIMEOUT_MS` (5 min) for bodies. |
| Presign | OFF by default. When enabled: GET only, expiry capped (default 900 s, max 3600), https only (loopback http for tests). A presigned URL is a bearer capability: never log it. |
| Fail closed | Missing or invalid bucket, region, endpoint, SSE choice, KMS key id, limits or credentials provider throws `BLOB_MISCONFIGURED` at construction. There is no fallback to local disk or memory. HEAD cannot tell a missing bucket from a missing key (no body); GET can and reports a missing bucket as non-retryable `BLOB_UNAVAILABLE`. |
| Credentials | Never in code. Injected `CredentialsProvider`, else the default chain of `object-store.port.ts`: `OBJECT_STORE_ACCESS_KEY_ID` / `OBJECT_STORE_SECRET_ACCESS_KEY` / `OBJECT_STORE_SESSION_TOKEN`, then `AWS_*`, then the container role, then the instance role. Prefer the role (no static keys). |

## Environment variables

| Name | Required | Default | Meaning |
|---|---|---|---|
| `STORAGE_MODE` | for `storageAdapter()` | `local` | `s3` selects this adapter in the drop-in factory |
| `OBJECT_STORE_BUCKET` | yes | | bucket name (or the consumer's `bucketEnv`) |
| `OBJECT_STORE_REGION` | yes | `AWS_REGION` | region id (Huawei: for example the Cairo region id) |
| `OBJECT_STORE_SSE` | yes | | `kms`, `s3` or `none` |
| `OBJECT_STORE_SSE_KMS_KEY_ID` | with `kms` | | key id, alias or ARN |
| `OBJECT_STORE_PROVIDER` | no | `aws` | `aws`, `huawei-obs`, `s3-compatible` |
| `OBJECT_STORE_ENDPOINT` | unless `aws` | AWS regional | bare `https://` origin (loopback `http://` allowed for tests) |
| `OBJECT_STORE_FORCE_PATH_STYLE` | no | `false` (path style is forced for dotted bucket names and loopback) | `true` for providers without virtual-hosted style |
| `OBJECT_STORE_KEY_PREFIX` | no | empty | segments, for example `applicant-portal` |
| `OBJECT_STORE_VERIFY_SSE` | no | `true` | require the provider to echo the applied encryption |
| `OBJECT_STORE_PART_SIZE_MB` | no | `8` | 5 to 1024 |
| `OBJECT_STORE_CONCURRENCY` | no | `4` | 1 to 16 |
| `OBJECT_STORE_MAX_OBJECT_MB` | no | `5120` | hard cap per object |
| `OBJECT_STORE_TIMEOUT_MS`, `OBJECT_STORE_TRANSFER_TIMEOUT_MS` | no | `30000`, `300000` | |
| `OBJECT_STORE_MAX_ATTEMPTS` | no | `3` | 1 to 8, idempotent operations only |
| `OBJECT_STORE_PRESIGN`, `OBJECT_STORE_PRESIGN_MAX_SECONDS` | no | `false`, `900` | presigned GET |
| `OBJECT_STORE_CONDITIONAL_WRITES` | no | `true` | send `If-None-Match: *` |
| `OBJECT_STORE_CHECKSUM_HEADER` | no | `true` (`false` for `huawei-obs`) | send `x-amz-checksum-sha256` on single PUT |

## What the infrastructure must provide (founder / infra steps; nothing here creates any resource)

Bucket (AWS names; OBS equivalents exist, UNVERIFIED here):
- Private bucket in the chosen region, Block Public Access ON (all four), ACLs disabled (bucket owner enforced), TLS only.
- Default encryption SSE-KMS with the Kiorly key (bucket key enabled), plus a bucket policy that denies any request with `aws:SecureTransport` false. Do not add a policy that denies `s3:PutObject` when the encryption header is absent without testing multipart on TEST first: part uploads carry no encryption header, and such a deny can reject them (UNVERIFIED either way). The adapter already refuses to report success when the provider does not echo the requested encryption.
- Versioning ON (recommended for the applicant portal; then deletes need `s3:DeleteObjectVersion` and a noncurrent-version expiry that matches the retention policy).
- Lifecycle rule: abort incomplete multipart uploads after 7 days (the backstop for a crashed upload).
- Access logging to a separate private bucket (optional but recommended).

KMS: one customer-managed symmetric key, rotation ON, key policy lets only the service role use it (`kms:GenerateDataKey`, `kms:Decrypt`).

Least-privilege policy for the service role (placeholders only; replace the angle-bracket values; the `ListBucket` statement is needed so a missing key answers 404 instead of 403):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "BlobObjects",
      "Effect": "Allow",
      "Action": ["s3:PutObject", "s3:GetObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
      "Resource": "arn:aws:s3:::<BUCKET>/<PREFIX>/tenants/*"
    },
    {
      "Sid": "BlobListForNotFound",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<BUCKET>",
      "Condition": { "StringLike": { "s3:prefix": ["<PREFIX>/tenants/*"] } }
    },
    {
      "Sid": "BlobKmsUse",
      "Effect": "Allow",
      "Action": ["kms:GenerateDataKey", "kms:Decrypt"],
      "Resource": "arn:aws:kms:<REGION>:<ACCOUNT_ID>:key/<KEY_ID>"
    }
  ]
}
```

Bucket policy sketch (TLS only):

```json
{
  "Version": "2012-10-17",
  "Statement": [
    { "Sid": "DenyInsecureTransport", "Effect": "Deny", "Principal": "*", "Action": "s3:*",
      "Resource": ["arn:aws:s3:::<BUCKET>", "arn:aws:s3:::<BUCKET>/*"],
      "Condition": { "Bool": { "aws:SecureTransport": "false" } } }
  ]
}
```

## Provider services (applicant portal) wiring

1. Pin `@kiorly/platform` 0.10.0: release asset from the existing `release-platform-artifact` procedure (URL, sha256 and source commit are in the release and in the mailbox ANSWER), in `libs.lock.json` `artifacts.platform`.
2. In `apps/api/src/applicant-portal/applicant-portal.module.ts` keep `STORAGE` from `@kiorly/platform/common/storage` and take the factory from the new entry: `import { STORAGE } from '@kiorly/platform/common/storage'; import { platform } from '@kiorly/platform'; { provide: STORAGE, useFactory: () => platform.storageAdapter() }`. Keys already look like `applicant/<draftId>/<docId>`, so the first segment `applicant` is the tenant namespace and the provider key is `<prefix>/tenants/applicant/<draftId>/<docId>` (the ids use `[A-Za-z0-9_-]`).
3. TEST environment variables: `STORAGE_MODE=s3`, `OBJECT_STORE_BUCKET`, `OBJECT_STORE_REGION`, `OBJECT_STORE_SSE=kms`, `OBJECT_STORE_SSE_KMS_KEY_ID`, `OBJECT_STORE_KEY_PREFIX=applicant-portal`; credentials from the task role, never static keys. For Huawei OBS add `OBJECT_STORE_PROVIDER=huawei-obs` and `OBJECT_STORE_ENDPOINT`.
4. Existing objects on the instance volume stay readable only through the local adapter: plan a one-off, idempotent copy (read local, `put` with the same key) before switching a live environment; new environments start empty.

## Tests

- Unit (CI, `npm run test:unit`): `s3-blob-store.unit.spec.ts` and `storage-adapter.unit.spec.ts`, with an in-memory S3 that checks payload hashes, conditional writes, multipart, SSE echo and scripted faults.
- Real server (`npm run test:s3-server`, skipped without `S3_TEST_ENDPOINT`): `s3-blob-store.s3-server.spec.ts` round-trips small and multipart objects, wrong-checksum rejection, in-flight tampering, read corruption, concurrent writers, tenant-prefix isolation, delete, presign, wrong credentials and a missing bucket. Run it against a local container on a private loopback port, for example:

```bash
docker run -d --name blob-test -p 127.0.0.1:<PORT>:9000 -e RUSTFS_ACCESS_KEY=<TEST_KEY> -e RUSTFS_SECRET_KEY=<TEST_SECRET> -e RUSTFS_ADDRESS=:9000 rustfs/rustfs:latest /data
S3_TEST_ENDPOINT=http://127.0.0.1:<PORT> S3_TEST_ACCESS_KEY=<TEST_KEY> S3_TEST_SECRET_KEY=<TEST_SECRET> npm run test:s3-server
docker rm -f blob-test
```

  `S3_TEST_SSE=s3` or `kms:<key id>` adds the encryption round-trip on a server that has an encryption backend. Remove the container afterwards.

## Not covered (UNVERIFIED)

Real AWS S3, real KMS and Huawei OBS were not exercised (no credentials, no resources). SSE-S3 headers were exercised against an emulator only; SSE-KMS key handling is unit-tested. Server-side listing or bulk purge of a tenant is not part of this API (use the existing `ObjectStore.list`).
