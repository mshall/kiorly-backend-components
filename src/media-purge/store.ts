import type { PurgeJob, PurgeJobStore } from './types';

const clone = <T>(v: T): T => structuredClone(v);
const TERMINAL = new Set(['CONFIRMED', 'DEAD_LETTER']);

/** Reference store: tenant scoped lookups, idempotent create, fence-checked saves, lease takeover. Every real store must pass `jobStoreContract` in the spec. */
export class InMemoryPurgeJobStore implements PurgeJobStore {
  private readonly jobs = new Map<string, PurgeJob>();
  private readonly keys = new Map<string, string>();
  private k(tenantId: string, jobId: string) { return `${tenantId}\u0000${jobId}`; }
  async createIfAbsent(job: PurgeJob) {
    const natural = `${job.tenantId}\u0000${job.assetId}\u0000${job.consentVersion}`;
    const existing = this.keys.get(natural);
    if (existing) return { job: clone(this.jobs.get(existing)!), created: false };
    this.jobs.set(this.k(job.tenantId, job.jobId), clone(job));
    this.keys.set(natural, this.k(job.tenantId, job.jobId));
    return { job: clone(job), created: true };
  }
  async get(tenantId: string, jobId: string) { const j = this.jobs.get(this.k(tenantId, jobId)); return j ? clone(j) : null; }
  async findByAsset(tenantId: string, assetId: string) { return [...this.jobs.values()].filter((j) => j.tenantId === tenantId && j.assetId === assetId).map(clone); }
  async claimDue(now: number, owner: string, leaseMs: number, limit: number) {
    const out: PurgeJob[] = [];
    for (const j of [...this.jobs.values()].sort((a, b) => a.nextRunAt - b.nextRunAt)) {
      if (out.length >= limit) break;
      if (TERMINAL.has(j.state) || j.nextRunAt > now || (j.lease && j.lease.until > now)) continue;
      j.fence += 1; j.lease = { owner, until: now + leaseMs };
      out.push(clone(j));
    }
    return out;
  }
  async save(job: PurgeJob, expectedFence: number) {
    const cur = this.jobs.get(this.k(job.tenantId, job.jobId));
    if (!cur || cur.fence !== expectedFence) return false;
    this.jobs.set(this.k(job.tenantId, job.jobId), clone({ ...job, fence: expectedFence }));
    return true;
  }
  async listDeadLetter(tenantId: string) { return [...this.jobs.values()].filter((j) => j.tenantId === tenantId && j.state === 'DEAD_LETTER').map(clone); }
}
