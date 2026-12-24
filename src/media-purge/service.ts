import { createHash } from 'node:crypto';
import {
  MediaWithdrawnError, RevocationUnavailableError,
  type AuditSink, type MediaAssetRef, type OriginAccessRevoker, type PurgeJob, type PurgeJobStore, type PurgeMetrics, type RevocationLedger, type TenantDirectory, type WithdrawRequest,
} from './types';

const ID = /^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/;
export const assertAssetRef = (a: MediaAssetRef): void => {
  if (!ID.test(a.tenantId) || !ID.test(a.assetId) || !Number.isInteger(a.consentVersion) || a.consentVersion < 0) throw new Error('invalid media asset ref');
};
export const jobIdOf = (a: MediaAssetRef) => `mpj-${createHash('sha256').update(`${a.tenantId}|${a.assetId}|${a.consentVersion}`).digest('hex').slice(0, 24)}`;

export interface MediaPurgeServiceDeps {
  ledger: RevocationLedger; revoker: OriginAccessRevoker; store: PurgeJobStore; directory: TenantDirectory;
  audit: AuditSink; metrics: PurgeMetrics; now: () => number;
}

/**
 * Product entry point. Revocation is committed BEFORE any CDN work and never depends on the CDN: a CDN failure cannot delay or undo it.
 * Throws only if the revocation ledger itself cannot commit (the caller must retry; nothing was revoked).
 */
export class MediaPurgeService {
  constructor(private readonly d: MediaPurgeServiceDeps) {}

  async withdraw(req: WithdrawRequest): Promise<{ jobId: string; revokedAt: number; originRevoked: boolean; created: boolean }> {
    assertAssetRef(req.asset);
    const t0 = this.d.now();
    const rec = await this.d.ledger.revoke(req.asset, req.reason, t0);
    const owned = await this.d.directory.cdnTenantsOf(req.asset.tenantId).then((l) => l.filter((t) => t.ownerTenantId === req.asset.tenantId).map((t) => t.cdnTenantId), () => [] as string[]);
    const fresh: PurgeJob = {
      jobId: jobIdOf(req.asset), tenantId: req.asset.tenantId, assetId: req.asset.assetId, consentVersion: req.asset.consentVersion, reason: req.reason,
      requestId: req.requestId, actor: req.actor, state: 'REVOKED', createdAt: t0, revokedAt: rec.at, nextRunAt: t0,
      originRevoked: false, attempts: 0, targetedFailures: 0, generation: 0, fallbackCause: null, cdnTenantsAtCreation: owned,
      plan: null, submissions: [], submittedAt: null, probeStreak: 0, lease: null, fence: 0, lastError: null, confirmedAt: null,
    };
    const { job, created } = await this.d.store.createIfAbsent(fresh);
    const ev = (event: 'REVOKED' | 'ORIGIN_REVOKED' | 'ORIGIN_REVOKE_FAILED') => this.d.audit.append({ at: this.d.now(), jobId: job.jobId, tenantId: job.tenantId, assetId: job.assetId, requestId: req.requestId, actor: req.actor, event }).catch(() => undefined);
    if (created) await ev('REVOKED');
    let originRevoked = job.originRevoked;
    if (!originRevoked) {
      try {
        await this.d.revoker.revokeOrigin(req.asset); originRevoked = true; await ev('ORIGIN_REVOKED');
        await this.d.store.save({ ...job, originRevoked: true }, job.fence);
      } catch { await ev('ORIGIN_REVOKE_FAILED'); /* the ledger already denies at the gateway; the worker retries the origin revocation */ }
    }
    this.d.metrics.observe('media_purge.revoke_ms', this.d.now() - t0);
    this.d.metrics.inc(created ? 'media_purge.withdrawn' : 'media_purge.withdrawn_repeat');
    return { jobId: job.jobId, revokedAt: rec.at, originRevoked, created };
  }
}

/**
 * Publishers, snapshot builders and renderers call this with every media reference they are about to publish or render. A withdrawn asset is never republished and a
 * stale snapshot that still lists one is refused. Fail closed: if the ledger cannot answer, nothing is publishable.
 */
export async function assertPublishable(ledger: RevocationLedger, refs: readonly { tenantId: string; assetId: string }[]): Promise<void> {
  const withdrawn: string[] = [];
  for (const r of refs) {
    let revoked: boolean;
    try { revoked = await ledger.isRevoked(r.tenantId, r.assetId); } catch { throw new RevocationUnavailableError(); }
    if (revoked) withdrawn.push(r.assetId);
  }
  if (withdrawn.length) throw new MediaWithdrawnError(withdrawn);
}
