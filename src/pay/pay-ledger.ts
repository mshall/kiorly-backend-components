import type { Tx } from '../prisma/prisma.service';
import { assertValid, type LedgerTxInput, type Posting } from './ledger';

/**
 * Idempotent ledger write shared by PayService and the PAY-READY services (disputes, reconciliation): one LedgerTx per idempotency key, balanced and single-sided by construction (and by the database triggers). Returns false for a replay.
 * The ledger is append-only at the database (migration 20270506091500, G16): a wrong posting is corrected by a reversal, never edited.
 * Every entry carries the currency of the money it moves (the payment's currency when `paymentId` is given; before WS2 every entry defaulted to EGP), and the database checks the balance per currency.
 */
export async function postLedgerTx(tx: Tx, t: LedgerTxInput & { bookingId?: string | null; paymentId?: string; clinicId?: string; memo?: string; currency?: string }): Promise<boolean> {
  assertValid(t.postings);
  const exists = await tx.ledgerTx.findUnique({ where: { idempotencyKey: t.key } });
  if (exists) return false;
  const currency = t.currency ?? (t.paymentId ? (await tx.paymentIntent.findUnique({ where: { id: t.paymentId }, select: { currency: true } }))?.currency : undefined) ?? 'EGP';
  await tx.ledgerTx.create({
    data: { idempotencyKey: t.key, kind: t.kind, bookingId: t.bookingId ?? undefined, paymentId: t.paymentId, clinicId: t.clinicId, memo: t.memo, entries: { create: t.postings.map((p: Posting) => ({ account: p.account, debitMinor: p.debit, creditMinor: p.credit, currency })) } },
  });
  return true;
}

/** A reversal of an earlier ledger transaction: the same accounts with debit and credit swapped, under its own idempotency key `reversal:<original key>`. The original stays untouched. */
export async function reverseLedgerTx(tx: Tx, originalKey: string, reason: string): Promise<boolean> {
  const orig = await tx.ledgerTx.findUnique({ where: { idempotencyKey: originalKey }, include: { entries: true } });
  if (!orig) throw new Error(`LEDGER_TX_NOT_FOUND: ${originalKey}`);
  const key = `reversal:${originalKey}`;
  if (await tx.ledgerTx.findUnique({ where: { idempotencyKey: key } })) return false;
  await tx.ledgerTx.create({
    data: { idempotencyKey: key, kind: `REVERSAL:${orig.kind}`, bookingId: orig.bookingId ?? undefined, paymentId: orig.paymentId ?? undefined, clinicId: orig.clinicId ?? undefined, memo: reason.slice(0, 500), entries: { create: orig.entries.map((e) => ({ account: e.account, debitMinor: e.creditMinor, creditMinor: e.debitMinor, currency: e.currency })) } },
  });
  return true;
}
