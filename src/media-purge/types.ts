/**
 * Shared media purge capability (reg-ps-b06-1). Cloud neutral: products depend on these ports only; the CDN is an adapter.
 * Design: Clinic `_docs/architecture-hardening/AH-PS-B06_MEDIA_PURGE_DESIGN_2026-12-25.md`. No AWS SDK, no network, no PHI in any field here:
 * ids and counts only (a media URL may carry a token, so audit events never contain one).
 */
export type WithdrawReason = 'CONSENT_WITHDRAWN' | 'TAKEDOWN' | 'DELETE' | 'DOMAIN_REASSIGNED';

/** tenantId = the owning product tenant (organisation). Every port call is scoped by it. */
export interface MediaAssetRef { tenantId: string; assetId: string; consentVersion: number }

export interface WithdrawRequest { asset: MediaAssetRef; reason: WithdrawReason; requestId: string; actor: string }

export interface InventoryResult {
  /** The original object path (always probed). */
  original: string;
  /** Thumbnails, transformed derivatives, signed-URL path prefixes of the asset (invalidated and probed). */
  derivatives: string[];
  /** Cached rendered pages that embed the asset (invalidated, not probed: the page stays served without the image). */
  pages: string[];
  /** Published references such as snapshot media endpoints (invalidated and probed). */
  references: string[];
  /** false = the inventory may miss derivatives or pages: the plan falls back to the controlled tenant-wide purge. */
  complete: boolean;
}

export interface CdnTenant { cdnTenantId: string; ownerTenantId: string; /** https base used by the retrieval probe, e.g. a synthetic host in tests */ probeBaseUrl: string }

export type InvalidationStatus = 'IN_PROGRESS' | 'COMPLETED' | 'UNKNOWN';
export interface CdnPurgeAdapter {
  readonly name: 'cloudfront-tenant' | 'huawei-cdn' | 'fake';
  /** callerReference makes a repeat of the same request idempotent. */
  createInvalidation(r: { cdnTenantId: string; paths: string[]; callerReference: string }): Promise<{ invalidationId: string }>;
  getInvalidation(r: { cdnTenantId: string; invalidationId: string }): Promise<InvalidationStatus>;
}

export interface RevocationLedger {
  /** Durable, idempotent. alreadyRevoked = a record for (tenant, asset) existed. Must be the same store the media gateway reads. */
  revoke(a: MediaAssetRef, reason: WithdrawReason, now: number): Promise<{ at: number; alreadyRevoked: boolean }>;
  isRevoked(tenantId: string, assetId: string): Promise<boolean>;
}
export interface OriginAccessRevoker { revokeOrigin(a: MediaAssetRef): Promise<void> }
export interface MediaInventory { list(a: MediaAssetRef): Promise<InventoryResult> }
export interface TenantDirectory {
  /** CDN tenants the product tenant owns NOW (a store must never return another tenant's CDN tenant here). */
  cdnTenantsOf(tenantId: string): Promise<CdnTenant[]>;
  /** One CDN tenant by id, whoever owns it now (used to purge a tenant that was reassigned after the withdrawal). null = unknown. */
  describe(cdnTenantId: string): Promise<CdnTenant | null>;
}
export interface RetrievalProbe { check(url: string): Promise<{ denied: boolean; status: number }> }

export type PurgeState = 'REVOKED' | 'PLANNED' | 'SUBMITTED' | 'VERIFYING' | 'CONFIRMED' | 'DEAD_LETTER';
export interface PurgeSubmission { cdnTenantId: string; batch: number; generation: number; invalidationId: string; completed: boolean }
export interface PurgeJob {
  jobId: string; tenantId: string; assetId: string; consentVersion: number; reason: WithdrawReason; requestId: string; actor: string;
  state: PurgeState; createdAt: number; revokedAt: number; nextRunAt: number;
  originRevoked: boolean; attempts: number; targetedFailures: number;
  /** 0 = targeted plan, 1 = controlled tenant-wide fallback (used at most once). */
  generation: 0 | 1; fallbackCause: string | null;
  /** CDN tenants owned by the job's tenant when the withdrawal happened (reassignment safety). */
  cdnTenantsAtCreation: string[];
  plan: { invalidatePaths: string[]; probePaths: string[]; cdnTenants: CdnTenant[] } | null;
  submissions: PurgeSubmission[]; submittedAt: number | null; probeStreak: number;
  lease: { owner: string; until: number } | null; fence: number;
  lastError: string | null; confirmedAt: number | null;
}

export interface PurgeJobStore {
  /** Idempotent by (tenantId, assetId, consentVersion). */
  createIfAbsent(job: PurgeJob): Promise<{ job: PurgeJob; created: boolean }>;
  get(tenantId: string, jobId: string): Promise<PurgeJob | null>;
  findByAsset(tenantId: string, assetId: string): Promise<PurgeJob[]>;
  /** Jobs that are due and not leased (or whose lease expired). Increments fence and sets the lease. */
  claimDue(now: number, owner: string, leaseMs: number, limit: number): Promise<PurgeJob[]>;
  /** Compare and set on the fence the caller holds. false = lost the lease, caller must stop. */
  save(job: PurgeJob, expectedFence: number): Promise<boolean>;
  listDeadLetter(tenantId: string): Promise<PurgeJob[]>;
}

export interface PurgeAuditEvent {
  at: number; jobId: string; tenantId: string; assetId: string; requestId: string; actor: string;
  event: 'REVOKED' | 'ORIGIN_REVOKED' | 'ORIGIN_REVOKE_FAILED' | 'PLANNED' | 'SUBMITTED' | 'INVALIDATION_COMPLETED' | 'PROBE_DENIED' | 'PROBE_SERVED' | 'PROBE_ERROR'
    | 'FALLBACK' | 'RETRY' | 'CONFIRMED' | 'DEAD_LETTER';
  /** counts and codes only */
  detail?: Record<string, string | number | boolean>;
}
export interface AuditSink { append(e: PurgeAuditEvent): Promise<void> }
export interface PurgeMetrics { observe(name: string, value: number): void; inc(name: string): void }

export interface PurgeConfig {
  maxAttempts: number; targetedFailuresBeforeFallback: number; backoffBaseMs: number; backoffCapMs: number;
  pollMs: number; maxInvalidationWaitMs: number; probeStreak: number; probeIntervalMs: number; leaseMs: number;
}
export const DEFAULT_PURGE_CONFIG: PurgeConfig = {
  maxAttempts: 8, targetedFailuresBeforeFallback: 3, backoffBaseMs: 2_000, backoffCapMs: 300_000,
  pollMs: 5_000, maxInvalidationWaitMs: 15 * 60_000, probeStreak: 3, probeIntervalMs: 1_000, leaseMs: 60_000,
};

export class MediaWithdrawnError extends Error {
  readonly code = 'MEDIA_WITHDRAWN';
  constructor(readonly assetIds: string[]) { super(`withdrawn media referenced: ${assetIds.length}`); this.name = 'MediaWithdrawnError'; }
}
export class RevocationUnavailableError extends Error {
  readonly code = 'REVOCATION_UNAVAILABLE';
  constructor() { super('revocation state unavailable: fail closed'); this.name = 'RevocationUnavailableError'; }
}
export class CdnNotImplementedError extends Error {
  readonly code = 'CDN_NOT_IMPLEMENTED';
  constructor(name: string) { super(`${name} purge adapter is not implemented`); this.name = 'CdnNotImplementedError'; }
}
