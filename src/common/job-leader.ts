/**
 * AH-C5 (design §3.4): singleton-job leader lease on the existing KvState table (no schema change, works in both products and through the pool).
 *
 * One row per job: key `joblease:<name>`, value `{owner, token, exp}` (exp is epoch ms from the injected clock). Claim is atomic: `create` wins, a
 * unique violation (P2002) reads the row and either refuses (exp still in the future) or takes over an expired lease with a compare-and-set on
 * `updatedAt` (the same pattern as KvPortStateStore). While the leader runs its job a heartbeat renews the lease every ttl/3; the row is released in
 * `finally` on graceful completion, so the next caller can lead immediately. A killed process stops renewing and the lease is taken over after TTL.
 *
 * Honest limit (design §3.4): the scheduler wrapper can only hold this lease around jobs whose handler returns a promise. Jobs that return void (fire
 * and forget) are protected only at the moment they start, not for their duration; migrate the long ones to `registerJob` one by one.
 */
import { Logger } from '@nestjs/common';
import { randomBytes } from 'node:crypto';
import { hostname } from 'node:os';

export interface JobLeaderKvStateRow { key: string; value: unknown; updatedAt: Date }
export interface JobLeaderKvState {
  findUnique(args: { where: { key: string } }): Promise<JobLeaderKvStateRow | null>;
  create(args: { data: { key: string; value: unknown } }): Promise<unknown>;
  updateMany(args: { where: Record<string, unknown>; data: { value: unknown } }): Promise<{ count: number }>;
  deleteMany(args: { where: Record<string, unknown> }): Promise<{ count: number }>;
}
/** Structural surface of a Prisma client (PrismaService or a split client): only the KvState delegate is touched. */
export interface JobLeaderClient { kvState: JobLeaderKvState }
export interface JobLeaderOptions {
  /** Owner id recorded in the lease row; default hostname:pid:rand. */
  owner?: string;
  /** Clock in epoch ms (tests). Default Date.now. */
  now?: () => number;
  /** Set false to simulate a killed process that cannot renew (tests): the lease is then taken over only after TTL. */
  renew?: boolean;
}
interface LeaseValue { owner: string; token: string; exp: number }

const keyOf = (name: string) => `joblease:${name}`;

export class JobLeader {
  private readonly log = new Logger('job-leader');
  readonly ownerId: string;
  private readonly now: () => number;
  private readonly renewEnabled: boolean;
  constructor(private readonly client: JobLeaderClient, opts: JobLeaderOptions = {}) {
    this.ownerId = opts.owner ?? `${hostname()}:${process.pid}:${randomBytes(4).toString('hex')}`;
    this.now = opts.now ?? Date.now;
    this.renewEnabled = opts.renew !== false;
  }

  private static parse(value: unknown): LeaseValue | undefined {
    if (!value || typeof value !== 'object') return undefined;
    const v = value as Partial<LeaseValue>;
    return typeof v.token === 'string' && typeof v.exp === 'number' ? { owner: String(v.owner ?? ''), token: v.token, exp: v.exp } : undefined;
  }

  /** Try to become leader for `name`: create the row, or CAS-takeover an expired one. */
  private async acquire(name: string, token: string, ttlMs: number): Promise<boolean> {
    const key = keyOf(name);
    const lease: LeaseValue = { owner: this.ownerId, token, exp: this.now() + ttlMs };
    try {
      await this.client.kvState.create({ data: { key, value: lease } });
      return true;
    } catch (e) {
      if ((e as { code?: string } | undefined)?.code !== 'P2002') throw e;
      const row = await this.client.kvState.findUnique({ where: { key } });
      if (!row) {
        // released between our create and read: one more create attempt
        try { await this.client.kvState.create({ data: { key, value: lease } }); return true; }
        catch (e2) { if ((e2 as { code?: string } | undefined)?.code === 'P2002') return false; throw e2; }
      }
      const cur = JobLeader.parse(row.value);
      if (cur && cur.exp > this.now()) return false; // another live leader
      const r = await this.client.kvState.updateMany({ where: { key, updatedAt: row.updatedAt }, data: { value: lease } });
      return r.count === 1;
    }
  }

  /** Extend our lease only while the stored token is still ours; returns false when another owner holds it (fenced). */
  private async renew(name: string, token: string, ttlMs: number): Promise<boolean> {
    const key = keyOf(name);
    for (let attempt = 0; attempt < 2; attempt++) {
      const row = await this.client.kvState.findUnique({ where: { key } });
      if (!row) return false;
      const cur = JobLeader.parse(row.value);
      if (!cur || cur.token !== token) return false;
      const r = await this.client.kvState.updateMany({ where: { key, updatedAt: row.updatedAt }, data: { value: { owner: this.ownerId, token, exp: this.now() + ttlMs } } });
      if (r.count === 1) return true;
      // updatedAt moved under us: either our own previous renewal raced (retry reads the fresh row) or someone else took over (next read sees their token)
    }
    return false;
  }

  private async release(name: string, token: string): Promise<void> {
    const key = keyOf(name);
    const row = await this.client.kvState.findUnique({ where: { key } });
    if (!row) return;
    const cur = JobLeader.parse(row.value);
    if (!cur || cur.token !== token) return; // never delete another owner's lease
    await this.client.kvState.deleteMany({ where: { key, updatedAt: row.updatedAt } });
  }

  /**
   * Run `fn` only if this caller holds the leader lease for `name`. Returns `{ran:false}` immediately when another live leader exists; the lease is
   * renewed every ttl/3 while `fn` runs and released when it settles (success or throw). A lost lease stops the heartbeat and logs; the job's own
   * side effects must still be safe under a rare overlap (at-least-once world).
   */
  async runExclusive<T>(name: string, ttlMs: number, fn: () => Promise<T> | T): Promise<{ ran: boolean; result?: T }> {
    const ttl = Math.max(50, ttlMs);
    const token = randomBytes(12).toString('hex');
    if (!(await this.acquire(name, token, ttl))) return { ran: false };
    let lost = false;
    let hb: NodeJS.Timeout | undefined;
    if (this.renewEnabled) {
      hb = setInterval(() => {
        if (lost) return;
        void this.renew(name, token, ttl).then((ok) => {
          if (!ok && !lost) { lost = true; this.log.warn(`job leader lease lost for ${name} (owner ${this.ownerId}); heartbeat stopped`); if (hb) clearInterval(hb); }
        }).catch((e) => this.log.warn(`job leader renewal failed for ${name}: ${(e as Error).message}`));
      }, Math.max(20, Math.floor(ttl / 3)));
      hb.unref?.();
    }
    try {
      const result = await fn();
      if (lost) this.log.warn(`job ${name} finished after its leader lease was lost (owner ${this.ownerId})`);
      return { ran: true, result };
    } finally {
      if (hb) clearInterval(hb);
      await this.release(name, token).catch((e) => this.log.warn(`job leader release failed for ${name}: ${(e as Error).message}`));
    }
  }
}
