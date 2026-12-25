/**
 * Marketplace-owned patient-vault METADATA reads the Provider consumes instead of reading the marketplace's SharedRecord table (provider handle-reads wave 5; contract
 * `records.metadata.v1`, `@kiorly/contracts` 2.20.0, openapi/kiorly-records-metadata.v1.openapi.json). Shapes are declared structurally here so the platform package does not
 * depend on an unreleased contracts version; the marketplace implementation and the contract tests keep the two aligned.
 * VAULT METADATA ONLY: no read returns the encrypted payload, the storage key, the patient account, patient or clinic references, the revocation reason, the verification reference,
 * prescription state or the source event. Every read is scoped by `sub` (input only); another account's record answers exactly like a missing one (404 RECORD_NOT_FOUND).
 */
export type RecordsVaultKind = 'VISIT_SUMMARY' | 'PRESCRIPTION' | 'LAB_RESULT' | 'UPLOAD';
export type RecordsReleasedKind = 'VISIT_SUMMARY' | 'PRESCRIPTION' | 'LAB_RESULT';
export type RecordsVerifyStatus = 'VERIFIED' | 'UNVERIFIED' | 'WITHDRAWN';

export interface RecordsDescribeInput { sub: string; recordId: string; kind?: RecordsVaultKind }
export interface RecordDescription { recordId: string; kind: RecordsVaultKind; title: string | null; fileName: string | null; mimeType: string | null; sizeBytes: number | null; sha256: string | null }

export interface RecordsLabReportsInput { sub: string; orderRefs: string[] }
export interface RecordsLabReportItem { recordId: string; orderRef: string; sourceRef: string | null; reportVersion: number | null; verifyStatus: RecordsVerifyStatus | null; status: 'ACTIVE' | 'REVOKED'; signedAt: string | null }
export interface RecordsLabReportsAnswer { items: RecordsLabReportItem[]; asOf: string }

export interface RecordsReleasedDocumentsInput { sub: string; clinicId: string; kinds: RecordsReleasedKind[]; from: string; to: string; limit?: number }
export interface RecordsReleasedDocumentItem { recordId: string; kind: RecordsReleasedKind; title: string | null; signedAt: string | null }
export interface RecordsReleasedDocumentsAnswer { items: RecordsReleasedDocumentItem[]; asOf: string }

export interface RecordsResolveLabResultInput { sub: string; reportId: string }
export interface RecordsLabResultRef { recordId: string | null; asOf: string }

/** Four reads, no command. `describe` answers exactly the closed `RecordDescription` (the contract schema has no `asOf` there) or 404 RECORD_NOT_FOUND for a missing, other-account, revoked or other-kind record (the same answer for all four cases). */
export interface RecordsMetadataPort {
  describe(input: RecordsDescribeInput): Promise<RecordDescription>;
  labReports(input: RecordsLabReportsInput): Promise<RecordsLabReportsAnswer>;
  releasedDocuments(input: RecordsReleasedDocumentsInput): Promise<RecordsReleasedDocumentsAnswer>;
  resolveLabResult(input: RecordsResolveLabResultInput): Promise<RecordsLabResultRef>;
}

declare module './service-handles' {
  interface ServiceHandles {
    /** Served by the marketplace (it owns the patient vault); read by the provider lab and clinic sites. Fail closed: an unreachable marketplace is a typed 503 and the caller degrades (empty list, document unavailable) or denies. */
    recordsMetadata: RecordsMetadataPort;
  }
}
