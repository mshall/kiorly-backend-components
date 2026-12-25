/**
 * Kiorly Pay U2: the PostgreSQL adapter of the posting layer. A `PrismaRecoveryTx` wraps ONE Prisma transaction client owned by the caller; it adds no table: it writes `LedgerTx` and `LedgerEntry`
 * (append-only and balanced per currency by the existing database triggers) and `OutboxEvent` (the existing outbox, `dedupeKey` unique, so an event is enqueued once however often a request is replayed).
 * The lock is a transaction-scoped advisory lock keyed by provider and currency: payout claims and hold placement take the same one (A-9) and it is released at commit or rollback.
 */
import type { Tx } from '../../prisma/prisma.service';
import type { EnqueueInput } from '../../outbox/outbox.service';
import { isDebitNormal, assertSafeRef, assertCurrency } from './recovery-accounts';
import type { NewLedgerTx, RecoveryEvent, RecoveryLedgerTx, StoredLedgerTx } from './recovery-ledger.port';

/** The part of `OutboxService` this adapter uses; pass the real service to reuse its enqueue path. */
export interface OutboxEnqueuer { enqueue(client: Tx, e: EnqueueInput): Promise<unknown> }

export class PrismaRecoveryTx implements RecoveryLedgerTx {
  private readonly locked = new Set<string>();
  constructor(private readonly tx: Tx, private readonly outbox?: OutboxEnqueuer) {}

  private static lockKey(providerId: string, currency: string): string { return `kiorly-pay-recovery:${providerId}:${currency}`; }

  async lock(providerId: string, currency: string): Promise<void> {
    assertSafeRef(providerId, 'provider');
    assertCurrency(currency);
    const k = PrismaRecoveryTx.lockKey(providerId, currency);
    if (this.locked.has(k)) return;
    await this.tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${k}, 0))`;
    this.locked.add(k);
  }

  isLocked(providerId: string, currency: string): boolean { return this.locked.has(PrismaRecoveryTx.lockKey(providerId, currency)); }

  async find(key: string): Promise<StoredLedgerTx | null> {
    const r = await this.tx.ledgerTx.findUnique({ where: { idempotencyKey: key }, include: { entries: true } });
    if (!r) return null;
    const currencies = new Set(r.entries.map((e) => e.currency));
    return {
      key: r.idempotencyKey, kind: r.kind, providerId: r.clinicId ?? null, currency: currencies.size === 1 ? [...currencies][0]! : null,
      postings: r.entries.map((e) => ({ account: e.account, debit: e.debitMinor, credit: e.creditMinor })), paymentId: r.paymentId ?? null,
    };
  }

  async insert(t: NewLedgerTx): Promise<void> {
    await this.tx.ledgerTx.create({
      data: {
        idempotencyKey: t.key, kind: t.kind, clinicId: t.providerId, paymentId: t.paymentId, memo: t.memo,
        entries: { create: t.postings.map((p) => ({ account: p.account, debitMinor: p.debit, creditMinor: p.credit, currency: t.currency })) },
      },
    });
  }

  async balance(account: string, currency: string): Promise<number> {
    const r = await this.tx.ledgerEntry.aggregate({ where: { account, currency }, _sum: { debitMinor: true, creditMinor: true } });
    const d = r._sum.debitMinor ?? 0;
    const c = r._sum.creditMinor ?? 0;
    return isDebitNormal(account) ? d - c : c - d;
  }

  async emit(e: RecoveryEvent): Promise<void> {
    if (this.outbox) { await this.outbox.enqueue(this.tx, { type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, payload: e.payload, dedupeKey: e.dedupeKey }); return; }
    await this.tx.outboxEvent.createMany({ data: [{ type: e.type, aggregateType: e.aggregateType, aggregateId: e.aggregateId, target: 'INTERNAL', payload: e.payload, dedupeKey: e.dedupeKey }], skipDuplicates: true });
  }
}

/** Run `fn` in one Prisma transaction with a bound `PrismaRecoveryTx` (default read-committed isolation: the advisory lock, taken first, serialises writers per provider and currency). */
export async function inRecoveryTransaction<T>(prisma: { $transaction<R>(fn: (tx: Tx) => Promise<R>, opts?: { timeout?: number }): Promise<R> }, fn: (tx: RecoveryLedgerTx) => Promise<T>, outbox?: OutboxEnqueuer): Promise<T> {
  return prisma.$transaction((tx) => fn(new PrismaRecoveryTx(tx, outbox)), { timeout: 30_000 });
}
