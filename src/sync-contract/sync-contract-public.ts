// Public barrel of the shared sync-contract server kit (KUXF CAP-04). In-memory adapters are exported for tests and as the reference of the ports; test fakes (`sync-contract.testkit.testutil`) are not.
export * from './types';
export { parseSyncRequestHeaders, isSyncChannel } from './headers';
export type { ParsedSyncHeaders, ParseHeadersResult } from './headers';
export { fingerprintRequest, canonicalJson, keyDigest } from './fingerprint';
export { buildConflictEnvelope, checkBaseRevision, safeFields } from './revision';
export type { ConflictHints, RevisionCheck, RevisionPolicy } from './revision';
export { createSyncWriter, SyncContractConfigError } from './apply';
export type { SyncObservation, SyncWriteRequest, SyncWriter, SyncWriterConfig, WriteContext, WriteResult } from './apply';
export { toHttpResponse } from './http';
export { MemorySyncUnitOfWork, MemoryResourceTable } from './memory';
export type { MemoryFaults, MemoryResourceRow, MemorySyncTransaction } from './memory';
