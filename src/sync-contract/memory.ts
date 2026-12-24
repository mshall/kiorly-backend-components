import type { BeginOutcome, IdempotencyScope, IdempotencyStore, ResourceRef, ResourceSnapshot, StoredResult, SyncTransaction, SyncUnitOfWork } from './types';

// In-memory REFERENCE adapters: single process, for tests and as the executable description of the ports. NOT for production: a real service
// implements the three ports over its own database in one transaction (see docs/SYNC_CONTRACT.md for the SQL shape each call maps to).

interface Rec { fingerprint: string; status: 'pending' | 'done'; result?: StoredResult; expiresAt: number }
export interface MemoryResourceRow { revision: string; final: boolean; state: unknown }

const scopeKey = (s: IdempotencyScope, key: string) => JSON.stringify([s.tenantId, s.principalId, key]);
const resKey = (r: ResourceRef) => JSON.stringify([r.type, r.id]);
const cloneMap = <V>(m: Map<string, V>): Map<string, V> => new Map([...m].map(([k, v]) => [k, structuredClone(v)] as const));

class MemoryIdempotencyStore implements IdempotencyStore {
  constructor(private readonly records: Map<string, Rec>) {}
  async begin(scope: IdempotencyScope, key: string, fingerprint: string, nowMs: number, ttlMs: number): Promise<BeginOutcome> {
    const k = scopeKey(scope, key);
    const r = this.records.get(k);
    if (r && r.expiresAt > nowMs) {
      if (r.fingerprint !== fingerprint) return { kind: 'reused' };
      return r.status === 'done' && r.result ? { kind: 'replay', result: structuredClone(r.result) } : { kind: 'in_flight' };
    }
    this.records.set(k, { fingerprint, status: 'pending', expiresAt: nowMs + ttlMs });
    return { kind: 'new' };
  }
  async complete(scope: IdempotencyScope, key: string, result: StoredResult): Promise<void> {
    const r = this.records.get(scopeKey(scope, key));
    if (!r || r.status !== 'pending') throw new Error('IDEMPOTENCY_COMPLETE_WITHOUT_BEGIN');
    r.status = 'done'; r.result = structuredClone(result);
  }
  async purgeExpired(nowMs: number, limit: number): Promise<number> {
    let n = 0;
    for (const [k, r] of this.records) { if (n >= limit) break; if (r.expiresAt <= nowMs) { this.records.delete(k); n++; } }
    return n;
  }
}

/** The product's own table, as seen inside one transaction. A real product uses its ORM; this shows the conditional-write shape. */
export class MemoryResourceTable {
  constructor(private readonly rows: Map<string, MemoryResourceRow>) {}
  get(ref: ResourceRef): MemoryResourceRow | undefined { const r = this.rows.get(resKey(ref)); return r ? structuredClone(r) : undefined; }
  insert(ref: ResourceRef, state: unknown, revision = 'r1'): string {
    if (this.rows.has(resKey(ref))) throw new Error('RESOURCE_EXISTS');
    this.rows.set(resKey(ref), { revision, final: false, state: structuredClone(state) }); return revision;
  }
  /** `UPDATE ... SET state = $2, revision = next WHERE id = $1 AND revision = $3`: returns the new revision, or null when no row matched. */
  updateIfRevision(ref: ResourceRef, expectedRevision: string, state: unknown): string | null {
    const r = this.rows.get(resKey(ref));
    if (!r || r.revision !== expectedRevision || r.final) return null;
    r.revision = `r${Number(r.revision.slice(1)) + 1}`; r.state = structuredClone(state); return r.revision;
  }
  finalize(ref: ResourceRef): void { const r = this.rows.get(resKey(ref)); if (r) r.final = true; }
}

export interface MemorySyncTransaction extends SyncTransaction { readonly resources: MemoryResourceTable }

export interface MemoryFaults {
  /** Throws before the commit: the transaction is rolled back (a crash before commit). */
  readonly beforeCommit?: () => void | Promise<void>;
  /** Throws after the commit: the data is committed but the caller never learns (a crash before the response). */
  readonly afterCommit?: () => void | Promise<void>;
}

/**
 * Serialisable in-memory unit of work: transactions run one at a time (the mutex stands in for the unique-index and row locks of a real database),
 * work on a copy and commit it only when the callback resolves; a throw discards the copy and rethrows the same error.
 */
export class MemorySyncUnitOfWork implements SyncUnitOfWork<MemorySyncTransaction> {
  private records = new Map<string, Rec>();
  private rows = new Map<string, MemoryResourceRow>();
  private tail: Promise<unknown> = Promise.resolve();
  constructor(public faults: MemoryFaults = {}) {}

  async run<T>(fn: (tx: MemorySyncTransaction) => Promise<T>): Promise<T> {
    const turn = this.tail.then(() => undefined, () => undefined);
    let release!: () => void;
    this.tail = new Promise<void>((r) => { release = r; });
    await turn;
    try {
      const records = cloneMap(this.records); const rows = cloneMap(this.rows);
      const resources = new MemoryResourceTable(rows);
      const tx: MemorySyncTransaction = {
        idempotency: new MemoryIdempotencyStore(records), resources,
        lockResource: async (ref) => { const r = resources.get(ref); return r ? ({ revision: r.revision, final: r.final, state: r.state } as ResourceSnapshot) : null; },
      };
      const out = await fn(tx);
      await this.faults.beforeCommit?.();
      this.records = records; this.rows = rows;
      await this.faults.afterCommit?.();
      return out;
    } finally { release(); }
  }

  /** Test and retention helpers (read the committed state). */
  committedRecords(): number { return this.records.size; }
  peek(ref: ResourceRef): MemoryResourceRow | undefined { const r = this.rows.get(resKey(ref)); return r ? structuredClone(r) : undefined; }
  seed(ref: ResourceRef, state: unknown, revision = 'r1', final = false): void { this.rows.set(resKey(ref), { revision, final, state: structuredClone(state) }); }
  async purgeExpired(nowMs: number, limit = 1000): Promise<number> { return new MemoryIdempotencyStore(this.records).purgeExpired(nowMs, limit); }
}
