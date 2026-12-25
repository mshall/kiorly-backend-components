/**
 * Kiorly Pay U2: an in-memory ledger that implements the same `RecoveryLedgerTx` port, for unit and property tests (no database). One `run` is one transaction: it works on a copy and commits only if the
 * callback resolves, so a thrown error leaves nothing behind (like a rolled-back database transaction). It is single-process: the advisory-lock semantics are proven on real PostgreSQL instead.
 */
import { isDebitNormal } from './recovery-accounts';
import type { NewLedgerTx, RecoveryEvent, RecoveryLedgerTx, StoredLedgerTx } from './recovery-ledger.port';

interface State { txs: (StoredLedgerTx & { paymentId?: string; memo?: string })[]; events: RecoveryEvent[] }

export class InMemoryRecoveryLedger {
  private state: State = { txs: [], events: [] };

  async run<T>(fn: (tx: RecoveryLedgerTx) => Promise<T>): Promise<T> {
    const work: State = { txs: this.state.txs.map((t) => ({ ...t, postings: t.postings.map((p) => ({ ...p })) })), events: [...this.state.events] };
    const locked = new Set<string>();
    const tx: RecoveryLedgerTx = {
      lock: async (p, c) => { locked.add(`${p}:${c}`); },
      isLocked: (p, c) => locked.has(`${p}:${c}`),
      find: async (key) => { const t = work.txs.find((x) => x.key === key); return t ? { key: t.key, kind: t.kind, providerId: t.providerId, currency: t.currency, postings: t.postings.map((p) => ({ ...p })), paymentId: t.paymentId ?? null } : null; },
      insert: async (t: NewLedgerTx) => {
        if (work.txs.some((x) => x.key === t.key)) throw new Error(`duplicate idempotency key ${t.key}`);
        work.txs.push({ key: t.key, kind: t.kind, providerId: t.providerId, currency: t.currency, postings: t.postings.map((p) => ({ ...p })), paymentId: t.paymentId, memo: t.memo });
      },
      balance: async (account, currency) => {
        let d = 0; let c = 0;
        for (const t of work.txs) if (t.currency === currency) for (const p of t.postings) if (p.account === account) { d += p.debit; c += p.credit; }
        return isDebitNormal(account) ? d - c : c - d;
      },
      emit: async (e) => { if (!work.events.some((x) => x.dedupeKey === e.dedupeKey)) work.events.push(e); },
    };
    const out = await fn(tx);
    this.state = work;
    return out;
  }

  /** Seed money through the existing postings (capture and release) so a test starts from a real ledger state. */
  async seed(t: NewLedgerTx): Promise<void> {
    await this.run(async (tx) => { await tx.insert(t); });
  }

  transactions(): readonly StoredLedgerTx[] { return this.state.txs; }
  events(): readonly RecoveryEvent[] { return this.state.events; }
  memoOf(key: string): string | undefined { return this.state.txs.find((t) => t.key === key)?.memo; }
}
