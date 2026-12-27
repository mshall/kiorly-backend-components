import { createHash } from 'node:crypto';
import type { AuditRow } from './audit-event.contract';

/** Test-only in-memory databases. Writes of a transaction are buffered and applied on commit, so concurrent transactions and rollbacks behave like a real database. Not exported. */
export class ProducerDb {
  invoices: string[] = [];
  outbox: any[] = [];
  localAuditRows = 0; // direct writes to a local AuditLog (must stay 0 when the hook is on)
  failOutboxFor: string | null = null; // aggregateId whose outbox insert raises (a trigger)
  async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const inv: string[] = []; const out: any[] = [];
    const tx = {
      invoices: { push: (id: string) => inv.push(id) },
      outboxEvent: {
        createMany: async ({ data, skipDuplicates }: any) => {
          let count = 0;
          for (const d of data) {
            if (this.failOutboxFor && d.aggregateId === this.failOutboxFor) throw new Error('trigger: outbox insert refused');
            const dup = this.outbox.concat(out).some((o) => o.dedupeKey === d.dedupeKey);
            if (dup) { if (!skipDuplicates) throw new Error('unique'); continue; }
            out.push({ id: `ev${this.outbox.length + out.length}-${Math.random()}`, status: 'PENDING', ...d }); count++;
          }
          return { count };
        },
        findUnique: async ({ where }: any) => this.outbox.concat(out).find((o) => o.dedupeKey === where.dedupeKey) ?? null,
      },
      auditLog: { create: async () => { this.localAuditRows++; } },
    };
    const result = await fn(tx);
    this.invoices.push(...inv); this.outbox.push(...out);
    return result;
  }
}

export class OwnerDb {
  inbox = new Map<string, any>();
  audit = new Map<string, AuditRow>();
  private lock: Promise<unknown> = Promise.resolve();
  /** Transactions run one after another (stands in for the row locks a unique-key insert takes); a throw rolls the whole transaction back. */
  async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const run = this.lock.then(() => this.run(fn));
    this.lock = run.catch(() => undefined);
    return run;
  }
  private async run<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const inbox = new Map(this.inbox); const audit = new Map(this.audit);
    const tx = {
      inboxEvent: {
        createMany: async ({ data, skipDuplicates }: any) => {
          let count = 0;
          for (const d of data) { const k = `${d.consumer}|${d.eventId}`; if (inbox.has(k)) { if (!skipDuplicates) throw new Error('dup'); continue; } inbox.set(k, { ...d, status: 'RECEIVED' }); count++; }
          return { count };
        },
        update: async ({ where, data }: any) => { Object.assign(inbox.get(`${where.consumer_eventId.consumer}|${where.consumer_eventId.eventId}`), data); },
      },
      auditLog: {
        createMany: async ({ data, skipDuplicates }: any) => {
          let count = 0;
          for (const d of data) { if (audit.has(d.id)) { if (!skipDuplicates) throw new Error('unique id'); continue; } audit.set(d.id, { ...d }); count++; }
          return { count };
        },
      },
    };
    const result = await fn(tx); // a throw leaves this.inbox and this.audit untouched (rollback)
    this.inbox = inbox; this.audit = audit;
    return result;
  }
}

/** Stand-in for the owner's read-time chain (recomputed over rows ordered by (createdAt, id), digest of the immutable fields). The real audit-integrity.ts lives in the Clinic repo and is not run here. */
export function chainHeads(rows: Iterable<AuditRow>): Record<string, { head: string; count: number }> {
  const by = new Map<string, AuditRow[]>();
  for (const r of rows) (by.get(r.tenantId) ?? by.set(r.tenantId, []).get(r.tenantId)!).push(r);
  const out: Record<string, { head: string; count: number }> = {};
  for (const [t, list] of by) {
    list.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
    let head = 'GENESIS';
    for (const r of list) head = createHash('sha256').update(`${head}|${r.id}|${r.tenantId}|${r.actorId}|${r.action}|${r.resource}|${r.resourceId}|${r.createdAt.toISOString()}|${JSON.stringify(r.metadata)}`).digest('hex');
    out[t] = { head, count: list.length };
  }
  return out;
}

/** Deterministic PRNG (mulberry32) so a failing shuffle can be replayed. */
export function rng(seed: number) { let a = seed >>> 0; return () => { a = (a + 0x6d2b79f5) >>> 0; let t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; }; }
export function shuffle<T>(xs: T[], r: () => number): T[] { const a = [...xs]; for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; }
