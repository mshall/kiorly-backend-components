import { createHash } from 'node:crypto';
import { batchesOf, planPurge, WILDCARD_PATH } from './plan';
import {
  DEFAULT_PURGE_CONFIG,
  type AuditSink, type CdnPurgeAdapter, type CdnTenant, type MediaInventory, type OriginAccessRevoker, type PurgeAuditEvent, type PurgeConfig, type PurgeJob, type PurgeJobStore,
  type PurgeMetrics, type RetrievalProbe, type TenantDirectory,
} from './types';

export interface PurgeWorkerDeps {
  store: PurgeJobStore; adapter: CdnPurgeAdapter; inventory: MediaInventory; directory: TenantDirectory; probe: RetrievalProbe; revoker: OriginAccessRevoker;
  audit: AuditSink; metrics: PurgeMetrics; now: () => number; rng?: () => number; owner?: string; config?: Partial<PurgeConfig>;
}
type Next = 'continue' | 'wait';
const MAX_STEPS = 16;
const codeOf = (e: unknown) => { const n = (e as { code?: unknown })?.code; return typeof n === 'string' && /^[A-Z_]{3,40}$/.test(n) ? n : (e as Error)?.name === 'Error' ? 'UPSTREAM_ERROR' : String((e as Error)?.name ?? 'ERROR').slice(0, 40); };

/**
 * Durable purge state machine. Safety properties (each covered by a test):
 * - never CONFIRMED because the CDN accepted a request: needs COMPLETED invalidations AND `probeStreak` consecutive denied retrieval checks;
 * - a probe that errors is not a denial;
 * - nothing here can restore content (there is no un-revoke path); DEAD_LETTER leaves the asset revoked;
 * - repeats are idempotent (caller reference derived from job, tenant, generation and batch);
 * - the tenant-wide fallback runs at most once, only on the CDN tenants the job's tenant owns now.
 */
export class PurgeWorker {
  private readonly cfg: PurgeConfig;
  constructor(private readonly d: PurgeWorkerDeps) { this.cfg = { ...DEFAULT_PURGE_CONFIG, ...(d.config ?? {}) }; }

  async runOnce(limit = 10): Promise<{ processed: number; confirmed: number; deadLettered: number }> {
    const now = this.d.now();
    const jobs = await this.d.store.claimDue(now, this.d.owner ?? 'worker', this.cfg.leaseMs, limit);
    let confirmed = 0, deadLettered = 0;
    for (const job of jobs) {
      const res = await this.process(job);
      if (res === 'CONFIRMED') confirmed++;
      if (res === 'DEAD_LETTER') deadLettered++;
    }
    return { processed: jobs.length, confirmed, deadLettered };
  }

  private async process(job: PurgeJob): Promise<string> {
    const fence = job.fence;
    for (let i = 0; i < MAX_STEPS; i++) {
      let next: Next;
      try { next = await this.step(job); } catch (e) { next = await this.fail(job, codeOf(e)); }
      if (!(await this.d.store.save(job, fence))) return 'LEASE_LOST';
      if (next === 'wait' || job.state === 'CONFIRMED' || job.state === 'DEAD_LETTER') break;
    }
    job.lease = null; await this.d.store.save(job, fence);
    return job.state;
  }

  private async step(job: PurgeJob): Promise<Next> {
    const now = this.d.now();
    switch (job.state) {
      case 'REVOKED': return this.plan(job, now);
      case 'PLANNED': return this.submit(job, now);
      case 'SUBMITTED': return this.poll(job, now);
      case 'VERIFYING': return this.verify(job, now);
      default: return 'wait';
    }
  }

  private ev(job: PurgeJob, event: PurgeAuditEvent['event'], detail?: PurgeAuditEvent['detail']) {
    return this.d.audit.append({ at: this.d.now(), jobId: job.jobId, tenantId: job.tenantId, assetId: job.assetId, requestId: job.requestId, actor: job.actor, event, detail }).catch(() => undefined);
  }
  private asset(job: PurgeJob) { return { tenantId: job.tenantId, assetId: job.assetId, consentVersion: job.consentVersion }; }

  private async fail(job: PurgeJob, code: string): Promise<Next> {
    const now = this.d.now();
    job.attempts += 1; job.lastError = code; job.probeStreak = 0;
    this.d.metrics.inc('media_purge.retry');
    if (job.attempts >= this.cfg.maxAttempts) {
      job.state = 'DEAD_LETTER'; job.nextRunAt = Number.MAX_SAFE_INTEGER;
      await this.ev(job, 'DEAD_LETTER', { attempts: job.attempts, code });
      this.d.metrics.inc('media_purge.dead_letter');
      return 'wait';
    }
    const base = Math.min(this.cfg.backoffCapMs, this.cfg.backoffBaseMs * 2 ** (job.attempts - 1));
    job.nextRunAt = now + Math.floor(base / 2 + (this.d.rng ?? Math.random)() * (base / 2));
    await this.ev(job, 'RETRY', { attempts: job.attempts, code });
    return 'wait';
  }

  /** Controlled tenant-wide fallback, once, only on tenants the job's tenant owns now. Audited with its cause. */
  private async toFallback(job: PurgeJob, cause: string): Promise<Next> {
    const owned = (await this.d.directory.cdnTenantsOf(job.tenantId)).filter((t) => t.ownerTenantId === job.tenantId);
    if (!owned.length) return this.fail(job, 'NO_OWNED_TENANT');
    job.generation = 1; job.fallbackCause = cause; job.probeStreak = 0;
    job.plan = { ...job.plan!, invalidatePaths: [WILDCARD_PATH], cdnTenants: owned };
    job.state = 'PLANNED'; job.nextRunAt = this.d.now();
    this.d.metrics.inc('media_purge.fallback');
    await this.ev(job, 'FALLBACK', { cause, tenants: owned.length });
    return 'continue';
  }

  private async plan(job: PurgeJob, now: number): Promise<Next> {
    if (!job.originRevoked) {
      try { await this.d.revoker.revokeOrigin(this.asset(job)); job.originRevoked = true; await this.ev(job, 'ORIGIN_REVOKED'); }
      catch (e) { await this.ev(job, 'ORIGIN_REVOKE_FAILED'); return this.fail(job, codeOf(e)); }
    }
    const inv = await this.d.inventory.list(this.asset(job));
    const p = planPurge(inv);
    const owned = (await this.d.directory.cdnTenantsOf(job.tenantId)).filter((t) => t.ownerTenantId === job.tenantId);
    // Targeted paths are asset-specific, so a tenant reassigned since the withdrawal is still purged of them. The wildcard never touches a tenant we do not own now.
    const former: CdnTenant[] = [];
    for (const id of job.cdnTenantsAtCreation) {
      if (owned.some((t) => t.cdnTenantId === id)) continue;
      const t = await this.d.directory.describe(id); if (t) former.push(t);
    }
    const targeted: CdnTenant[] = [...owned, ...former];
    const tenants = p.fallbackCause ? owned : targeted;
    if (!tenants.length) return this.fail(job, 'NO_CDN_TENANT');
    job.plan = { invalidatePaths: p.invalidatePaths, probePaths: p.probePaths, cdnTenants: tenants };
    if (p.fallbackCause) { job.generation = 1; job.fallbackCause = p.fallbackCause; this.d.metrics.inc('media_purge.fallback'); await this.ev(job, 'FALLBACK', { cause: p.fallbackCause, tenants: tenants.length }); }
    job.state = 'PLANNED'; job.nextRunAt = now;
    await this.ev(job, 'PLANNED', { paths: p.invalidatePaths.length, probes: p.probePaths.length, tenants: tenants.length, fallback: job.generation === 1 });
    return 'continue';
  }

  private refOf(job: PurgeJob, cdnTenantId: string, batch: number) {
    return `kmp-${createHash('sha256').update(`${job.jobId}|${cdnTenantId}|${job.generation}|${batch}`).digest('hex').slice(0, 40)}`;
  }

  private async submit(job: PurgeJob, now: number): Promise<Next> {
    const plan = job.plan!;
    const batches = batchesOf(plan.invalidatePaths);
    try {
      for (const t of plan.cdnTenants) {
        for (const [i, paths] of batches.entries()) {
          if (job.submissions.some((s) => s.cdnTenantId === t.cdnTenantId && s.batch === i && s.generation === job.generation)) continue;
          const r = await this.d.adapter.createInvalidation({ cdnTenantId: t.cdnTenantId, paths, callerReference: this.refOf(job, t.cdnTenantId, i) });
          job.submissions.push({ cdnTenantId: t.cdnTenantId, batch: i, generation: job.generation, invalidationId: r.invalidationId, completed: false });
          await this.d.store.save(job, job.fence);
        }
      }
    } catch (e) {
      if (job.generation === 0 && ++job.targetedFailures >= this.cfg.targetedFailuresBeforeFallback) return this.toFallback(job, 'TARGETED_FAILED');
      return this.fail(job, codeOf(e));
    }
    job.state = 'SUBMITTED'; job.submittedAt = now; job.nextRunAt = now + this.cfg.pollMs;
    await this.ev(job, 'SUBMITTED', { submissions: job.submissions.filter((s) => s.generation === job.generation).length });
    return 'wait';
  }

  private async poll(job: PurgeJob, now: number): Promise<Next> {
    for (const s of job.submissions.filter((x) => x.generation === job.generation && !x.completed)) {
      const st = await this.d.adapter.getInvalidation({ cdnTenantId: s.cdnTenantId, invalidationId: s.invalidationId });
      if (st === 'UNKNOWN') return this.fail(job, 'INVALIDATION_UNKNOWN');
      if (st === 'COMPLETED') { s.completed = true; await this.ev(job, 'INVALIDATION_COMPLETED', { batch: s.batch }); }
    }
    if (job.submissions.filter((x) => x.generation === job.generation).every((x) => x.completed)) {
      job.state = 'VERIFYING'; job.probeStreak = 0; job.nextRunAt = now; return 'continue';
    }
    if (now - (job.submittedAt ?? now) > this.cfg.maxInvalidationWaitMs) {
      if (job.generation === 0) return this.toFallback(job, 'INVALIDATION_TIMEOUT');
      return this.fail(job, 'INVALIDATION_TIMEOUT');
    }
    job.nextRunAt = now + this.cfg.pollMs; return 'wait';
  }

  private async verify(job: PurgeJob, now: number): Promise<Next> {
    const plan = job.plan!;
    let served = 0, errors = 0;
    for (const t of plan.cdnTenants) {
      for (const path of plan.probePaths) {
        try { if (!(await this.d.probe.check(`${t.probeBaseUrl.replace(/\/+$/, '')}${path}`)).denied) served++; } catch { errors++; }
      }
    }
    if (errors) { await this.ev(job, 'PROBE_ERROR', { errors }); return this.fail(job, 'PROBE_ERROR'); }
    if (served) {
      await this.ev(job, 'PROBE_SERVED', { served });
      if (job.generation === 0) return this.toFallback(job, 'SERVED_AFTER_COMPLETE');
      return this.fail(job, 'STILL_SERVED');
    }
    job.probeStreak += 1;
    await this.ev(job, 'PROBE_DENIED', { streak: job.probeStreak });
    if (job.probeStreak >= this.cfg.probeStreak) {
      job.state = 'CONFIRMED'; job.confirmedAt = now; job.lastError = null; job.lease = null;
      await this.ev(job, 'CONFIRMED', { ms: now - job.revokedAt });
      this.d.metrics.observe('media_purge.confirm_ms', now - job.revokedAt); this.d.metrics.inc('media_purge.confirmed');
      return 'wait';
    }
    job.nextRunAt = now + this.cfg.probeIntervalMs; return 'wait';
  }
}
