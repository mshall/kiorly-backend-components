/**
 * Kiorly Pay U2: the ten ledger invariants of the recovery and holds programme (design 4.7), as one PURE checker over a snapshot of ledger transactions.
 * The same function backs the property tests and the nightly sweep (U14 wires the schedule); it reads the ledger, never a derived cache, and reports; it never fixes anything.
 *
 *  I1  every transaction balances in each currency it touches            I6  recovered plus outstanding per payment never exceeds the provider share paid out
 *  I2  no UPDATE or DELETE on ledger rows (a database property: the        I7  everything leaving PAYABLE goes to exactly one known destination (payout, recovery, reserve or hold)
 *      PostgreSQL trigger refuses it; proven in the real-database tests)  I8  the accounting identity: debit-normal balances equal credit-normal balances, per currency
 *  I3  provider-scoped liabilities and the receivable are never negative  I9  no transaction crosses a currency or a provider
 *  I4  PROVIDER_RECEIVABLE equals the sum of the open claim balances      I10 no posting of provider money into Kiorly revenue or any account outside the allowed flows
 *  I5  PAYOUT_HOLD equals the sum of the open hold remainders
 * I4, I5 and I6 compare the ledger with stores the ledger does not own (claims, holds, payment shares); the caller passes them in `expected` and an absent expectation skips that check.
 */
import { assertFlows, isDebitNormal, mustStayNonNegative, parseAccount, providerOf, RecoveryLedgerError } from './recovery-accounts';
import type { StoredLedgerTx } from './recovery-ledger.port';

export type InvariantId = 'I1' | 'I3' | 'I4' | 'I5' | 'I6' | 'I7' | 'I8' | 'I9' | 'I10';
export interface InvariantViolation { id: InvariantId; detail: string }

export interface InvariantExpectations {
  /** Sum of the outstanding amounts of the open claims, per provider and currency (I4). */
  openClaims?: readonly { providerId: string; currency: string; outstanding: number }[];
  /** Sum of the open hold remainders, per provider and currency (I5). */
  openHolds?: readonly { providerId: string; currency: string; remainder: number }[];
  /** The provider share actually paid out, per payment (I6). */
  providerShare?: readonly { paymentId: string; currency: string; share: number }[];
}

const SOURCE_DESTINATIONS = ['PROVIDER_RECEIVABLE', 'PAYOUT_HOLD', 'PROVIDER_RESERVE', 'PAYOUT_IN_TRANSIT', 'PSP_CLEARING'];

export function checkLedgerInvariants(txs: readonly StoredLedgerTx[], expected: InvariantExpectations = {}): InvariantViolation[] {
  const out: InvariantViolation[] = [];
  const bal = new Map<string, number>(); // `${currency}|${account}` natural-side balance
  const add = (cur: string, account: string, delta: number) => bal.set(`${cur}|${account}`, (bal.get(`${cur}|${account}`) ?? 0) + delta);

  for (const t of txs) {
    // I1 per currency (entries carry their own currency through the tx currency in this snapshot).
    let d = 0; let c = 0;
    for (const p of t.postings) { d += p.debit; c += p.credit; }
    if (d !== c) out.push({ id: 'I1', detail: `${t.key}: debit ${d} credit ${c}` });
    // I9 one currency and at most one provider.
    if (t.currency === null) out.push({ id: 'I9', detail: `${t.key}: mixed or missing currency` });
    const providers = new Set<string>();
    for (const p of t.postings) { const pr = providerOf(p.account); if (pr !== null) providers.add(pr); }
    if (providers.size > 1) out.push({ id: 'I9', detail: `${t.key}: several providers` });
    if (t.providerId !== null && providers.size === 1 && !providers.has(t.providerId)) out.push({ id: 'I9', detail: `${t.key}: accounts belong to another provider than the transaction` });
    // I10 flows of provider money (only for the transactions of this programme: others are the existing flows and are not judged here).
    if (isProgrammeKind(t.kind)) {
      try { assertFlows(t.postings); } catch (e) { out.push({ id: 'I10', detail: `${t.key}: ${e instanceof RecoveryLedgerError ? e.message : String(e)}` }); }
    }
    if (t.currency !== null) for (const p of t.postings) add(t.currency, p.account, isDebitNormal(p.account) ? p.debit - p.credit : p.credit - p.debit);
  }

  // I3, I8 over the balances.
  const sums = new Map<string, { debitNormal: number; creditNormal: number }>();
  for (const [k, v] of bal) {
    const bar = k.indexOf('|');
    const cur = k.slice(0, bar);
    const account = k.slice(bar + 1);
    if (mustStayNonNegative(account) && v < 0) out.push({ id: 'I3', detail: `${account} ${cur} is ${v}` });
    const s = sums.get(cur) ?? { debitNormal: 0, creditNormal: 0 };
    if (isDebitNormal(account)) s.debitNormal += v; else s.creditNormal += v;
    sums.set(cur, s);
  }
  for (const [cur, s] of sums) if (s.debitNormal !== s.creditNormal) out.push({ id: 'I8', detail: `${cur}: debit-normal ${s.debitNormal} credit-normal ${s.creditNormal}` });

  // I7: each programme transaction that debits PAYABLE has exactly one known destination family.
  for (const t of txs) {
    if (!isProgrammeKind(t.kind) || t.kind.startsWith('REVERSAL:')) continue;
    const debitsPayable = t.postings.filter((p) => p.debit > 0 && parseAccount(p.account).family === 'PAYABLE');
    if (debitsPayable.length === 0) continue;
    const dests = new Set(t.postings.filter((p) => p.credit > 0).map((p) => parseAccount(p.account).family));
    if (dests.size !== 1 || !SOURCE_DESTINATIONS.includes([...dests][0]!)) out.push({ id: 'I7', detail: `${t.key}: PAYABLE leaves to ${[...dests].join(',') || 'nothing'}` });
  }

  // I4 and I5.
  if (expected.openClaims) {
    for (const e of expected.openClaims) {
      const v = bal.get(`${e.currency}|PROVIDER_RECEIVABLE:${e.providerId}`) ?? 0;
      if (v !== e.outstanding) out.push({ id: 'I4', detail: `${e.providerId} ${e.currency}: receivable ${v} but open claims ${e.outstanding}` });
    }
  }
  if (expected.openHolds) {
    for (const e of expected.openHolds) {
      const v = bal.get(`${e.currency}|PAYOUT_HOLD:${e.providerId}`) ?? 0;
      if (v !== e.remainder) out.push({ id: 'I5', detail: `${e.providerId} ${e.currency}: hold ${v} but open remainders ${e.remainder}` });
    }
  }
  // I6: funded per payment is not above the provider share.
  if (expected.providerShare) {
    const funded = new Map<string, number>();
    for (const t of txs) {
      if (t.kind !== 'RECOVERY_FUND_REFUND' || !t.paymentId || t.currency === null) continue;
      const recv = t.postings.filter((p) => parseAccount(p.account).family === 'PROVIDER_RECEIVABLE').reduce((s, p) => s + p.debit - p.credit, 0);
      funded.set(`${t.currency}|${t.paymentId}`, (funded.get(`${t.currency}|${t.paymentId}`) ?? 0) + recv);
    }
    for (const e of expected.providerShare) {
      const f = funded.get(`${e.currency}|${e.paymentId}`) ?? 0;
      if (f > e.share) out.push({ id: 'I6', detail: `payment ${e.paymentId}: ${f} attributed to the provider, share paid ${e.share}` });
    }
  }
  return out;
}

function isProgrammeKind(kind: string): boolean {
  const k = kind.startsWith('REVERSAL:') ? kind.slice('REVERSAL:'.length) : kind;
  return /^(RECOVERY_|RESERVE_|HOLD_|PAYOUT_SUBMIT|PAYOUT_RETURN)/.test(k);
}
