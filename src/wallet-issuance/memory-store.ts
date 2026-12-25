import type { CommitBatch, DistributionTokenRecord, PassRecord, RevocationEntry, WalletAuditEvent, WalletOutboxEvent, WalletStore } from './types';
import { isWalletTerminalState } from './vocabulary';

export interface MemoryWalletStore extends WalletStore {
  /** Everything committed, in order (the outbox rows and audit rows that a real store writes in the same transaction). */
  readonly outbox: readonly WalletOutboxEvent[];
  readonly audit: readonly WalletAuditEvent[];
  readonly passes: () => readonly PassRecord[];
  readonly tokens: () => readonly DistributionTokenRecord[];
  /** Test hook: the next commit throws (an unavailable database), nothing is written. */
  failNextCommit(): void;
}
/** Single-process reference store for tests and local development. Same contract as a database store: one atomic commit, compare-and-set per pass, unique reference and idempotency key. */
export function createMemoryWalletStore(): MemoryWalletStore {
  const passes = new Map<string, PassRecord>();
  const byRef = new Map<string, string>();
  const byIdem = new Map<string, string>();
  const tokens = new Map<string, DistributionTokenRecord>();
  const revoked = new Map<string, RevocationEntry>(); // key: tenant|ref
  const revocationLog: RevocationEntry[] = [];
  const outbox: WalletOutboxEvent[] = []; const audit: WalletAuditEvent[] = [];
  let seq = 0; let failNext = false;
  const clone = <T>(v: T): T => structuredClone(v);
  return {
    outbox, audit,
    passes: () => [...passes.values()].map(clone), tokens: () => [...tokens.values()].map(clone),
    failNextCommit() { failNext = true; },
    async getPass(id) { const p = passes.get(id); return p ? clone(p) : null; },
    async getPassByRef(ref) { const id = byRef.get(ref); const p = id ? passes.get(id) : undefined; return p ? clone(p) : null; },
    async findByIdempotency(tenantId, key) { const id = byIdem.get(`${tenantId}|${key}`); const p = id ? passes.get(id) : undefined; return p ? clone(p) : null; },
    async commit(b: CommitBatch) {
      if (failNext) { failNext = false; throw new Error('store unavailable'); }
      // validate everything first so a failed compare-and-set writes nothing
      const touched = new Set<string>();
      for (const w of b.writes) {
        const cur = passes.get(w.record.passId);
        if (touched.has(w.record.passId)) return false;
        touched.add(w.record.passId);
        if (w.expected === null) {
          if (cur || byRef.has(w.record.ref) || byIdem.has(`${w.record.tenantId}|${w.record.idempotencyKey}`)) return false;
        } else if (!cur || cur.state !== w.expected.state || cur.revision !== w.expected.revision) return false;
        else if (isWalletTerminalState(cur.state) && (w.record.state !== cur.state)) return false; // a terminal pass never reopens
      }
      for (const w of b.writes) {
        passes.set(w.record.passId, clone(w.record)); byRef.set(w.record.ref, w.record.passId); byIdem.set(`${w.record.tenantId}|${w.record.idempotencyKey}`, w.record.passId);
      }
      for (const t of b.tokens ?? []) tokens.set(t.tokenHash, clone(t));
      for (const r of b.revocations ?? []) {
        const k = `${r.tenantId}|${r.ref}`;
        if (!revoked.has(k)) { const e = { ...r, seq: ++seq }; revoked.set(k, e); revocationLog.push(e); }
      }
      outbox.push(...b.events.map(clone)); audit.push(...b.audit.map(clone));
      return true;
    },
    async consumeToken(tokenHash, bind, now) {
      const t = tokens.get(tokenHash);
      if (!t || t.consumedAt !== null || now >= t.expiresAt || t.tenantId !== bind.tenantId || t.subjectRef !== bind.subjectRef || t.deviceClass !== bind.deviceClass) return null;
      const next = { ...t, consumedAt: now }; tokens.set(tokenHash, next);
      return clone(next);
    },
    async isRevoked(tenantId, ref) { return revoked.has(`${tenantId}|${ref}`); },
    async listRevocations(tenantId, afterSeq, limit) { return revocationLog.filter((r) => r.tenantId === tenantId && (r.seq ?? 0) > afterSeq).slice(0, limit).map(clone); },
    async listExpirable(now, limit) { return [...passes.values()].filter((p) => !isWalletTerminalState(p.state) && now >= p.expiresAt).slice(0, limit).map(clone); },
    async listPendingVoids(limit) { return [...passes.values()].filter((p) => p.providerVoid === 'PENDING').slice(0, limit).map(clone); },
  };
}
