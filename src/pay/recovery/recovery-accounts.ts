/**
 * Kiorly Pay U2: ledger accounts of the recovery and holds programme (design 4.1).
 * Pure vocabulary, no I/O. The existing accounts stay in `../ledger.ts`; this file only ADDS names and the classification the posting layer needs.
 *
 * `PROVIDER_RECEIVABLE:<p>` is an ASSET (debit-normal): what a provider owes Kiorly after a refund or chargeback was paid out of Kiorly or PSP funds. It is never a negative PAYABLE
 * (the in-memory `LedgerBook` refuses negative liabilities by design). There is NO forfeit account and NO account that moves provider money to Kiorly revenue.
 */
export class RecoveryLedgerError extends Error {
  constructor(public readonly code: RecoveryLedgerErrorCode, message: string) {
    super(`${code}: ${message}`);
    this.name = 'RecoveryLedgerError';
  }
}

export type RecoveryLedgerErrorCode =
  | 'INVALID_REF'
  | 'INVALID_AMOUNT'
  | 'AMOUNT_TOO_LARGE'
  | 'INVALID_CURRENCY'
  | 'EMPTY_TRANSACTION'
  | 'UNBALANCED'
  | 'CURRENCY_MIXED'
  | 'PROVIDER_MIXED'
  | 'FLOW_FORBIDDEN'
  | 'NEGATIVE_BALANCE'
  | 'KEY_CONFLICT'
  | 'NOT_LOCKED'
  | 'REVERSAL_REFUSED'
  | 'DECISION_REFUSED'
  | 'APPROVAL_REFUSED'
  | 'INSUFFICIENT_FUNDS';

/** A provider or case reference that becomes part of an account name: no separator, no whitespace, bounded. Prevents one provider's id from spelling another account (isolation, I9). */
const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
export function assertSafeRef(value: unknown, what: string): asserts value is string {
  if (typeof value !== 'string' || !SAFE_REF.test(value)) throw new RecoveryLedgerError('INVALID_REF', `${what} is not a safe reference`);
}

/** `LedgerEntry.debitMinor` and `creditMinor` are 32-bit integers in the schema: a larger amount cannot be stored and is refused up front instead of failing at insert. */
export const LEDGER_COLUMN_MAX_MINOR = 2_147_483_647;
export function assertLedgerAmount(n: unknown, what = 'amount'): asserts n is number {
  if (typeof n !== 'number' || !Number.isSafeInteger(n) || n <= 0) throw new RecoveryLedgerError('INVALID_AMOUNT', `${what} must be a positive integer of minor units`);
  if (n > LEDGER_COLUMN_MAX_MINOR) throw new RecoveryLedgerError('AMOUNT_TOO_LARGE', `${what} exceeds the 32-bit ledger column`);
}
const CURRENCY = /^[A-Z]{3}$/;
export function assertCurrency(c: unknown): asserts c is string {
  if (typeof c !== 'string' || !CURRENCY.test(c)) throw new RecoveryLedgerError('INVALID_CURRENCY', 'currency must be an ISO 4217 code');
}

export const PLATFORM_REFUND_ADVANCE = 'PLATFORM_REFUND_ADVANCE';
export const RECOVERY_WRITE_OFF = 'RECOVERY_WRITE_OFF';

/** The existing account names this layer touches (kept in step with `../ledger.ts` by a test). */
export const EXISTING = {
  clearing: 'PSP_CLEARING',
  fees: 'PSP_FEES',
  refundPayable: 'REFUND_PAYABLE',
  marketplaceFees: 'MARKETPLACE_FEES',
  payable: (provider: string) => `PAYABLE:${provider}`,
} as const;

function ref(provider: string): string { assertSafeRef(provider, 'provider'); return provider; }

export const RA = {
  providerReceivable: (provider: string) => `PROVIDER_RECEIVABLE:${ref(provider)}`,
  providerReserve: (provider: string) => `PROVIDER_RESERVE:${ref(provider)}`,
  payoutHold: (provider: string) => `PAYOUT_HOLD:${ref(provider)}`,
  /** Per-provider in-transit amount (the global `PAYOUT_IN_TRANSIT` stays for history). */
  payoutInTransit: (provider: string) => `PAYOUT_IN_TRANSIT:${ref(provider)}`,
  payable: (provider: string) => EXISTING.payable(ref(provider)),
  /** Exists only so a recorded legal order can be honoured; usable only through the INACTIVE-until-validated disposition path. */
  legalDisposition: (caseRef: string) => { assertSafeRef(caseRef, 'caseRef'); return `LEGAL_DISPOSITION:${caseRef}`; },
} as const;

export interface ParsedAccount { family: string; ref: string | null }
export function parseAccount(account: string): ParsedAccount {
  const i = account.indexOf(':');
  return i < 0 ? { family: account, ref: null } : { family: account.slice(0, i), ref: account.slice(i + 1) };
}

/** Debit-normal families: assets and expenses. Everything else is credit-normal. Mirrors `DEBIT_NORMAL` in `../ledger.ts` plus the new receivable, advance and write-off accounts. */
const DEBIT_NORMAL_FAMILIES = new Set([
  'PSP_CLEARING', 'PSP_FEES', 'PROMO_FUNDED', 'SPONSOR_FUNDED', 'CORPORATE_FUNDED', 'CHARGEBACK_LOSS',
  'PROVIDER_RECEIVABLE', 'PLATFORM_REFUND_ADVANCE', 'RECOVERY_WRITE_OFF',
]);
export const isDebitNormal = (account: string): boolean => DEBIT_NORMAL_FAMILIES.has(parseAccount(account).family);

/** Provider-scoped accounts that can never be negative (invariant I3, and the receivable I4): checked before every insert and by the DB guard file. */
const NON_NEGATIVE_FAMILIES = new Set(['PAYABLE', 'PROVIDER_RESERVE', 'PAYOUT_HOLD', 'PAYOUT_IN_TRANSIT', 'PROVIDER_RECEIVABLE', 'LEGAL_DISPOSITION', 'HELD', 'REVIEW_HOLD']);
export const mustStayNonNegative = (account: string): boolean => {
  const p = parseAccount(account);
  return p.ref !== null && NON_NEGATIVE_FAMILIES.has(p.family);
};

/** The provider an account belongs to, or null for a global account and for a legal-disposition case. */
export function providerOf(account: string): string | null {
  const p = parseAccount(account);
  if (p.ref === null || p.family === 'LEGAL_DISPOSITION') return null;
  return p.ref;
}

/** Money that belongs to a provider and is owed to the provider: a posting may only move it to the destinations in FLOWS. Nothing here may reach Kiorly revenue. */
const PROVIDER_MONEY = new Set(['PAYABLE', 'PAYOUT_HOLD', 'PROVIDER_RESERVE', 'HELD', 'REVIEW_HOLD', 'PAYOUT_IN_TRANSIT']);

/**
 * Allowed destination families for a credit when the same transaction debits a provider-money family (I10 as an allowlist, not a denylist).
 * HELD and REVIEW_HOLD are not sources of any recovery or hold posting (their moves stay in the existing release path); PAYOUT_IN_TRANSIT leaves only by return (back to PAYABLE) or confirmation (to clearing).
 */
export const FLOWS: Readonly<Record<string, readonly string[]>> = {
  PAYABLE: ['PROVIDER_RECEIVABLE', 'PAYOUT_HOLD', 'PROVIDER_RESERVE', 'PAYOUT_IN_TRANSIT'],
  PAYOUT_HOLD: ['PAYABLE', 'PROVIDER_RECEIVABLE', 'LEGAL_DISPOSITION'],
  PROVIDER_RESERVE: ['PAYABLE', 'PROVIDER_RECEIVABLE'],
  HELD: [],
  REVIEW_HOLD: [],
  PAYOUT_IN_TRANSIT: ['PAYABLE', 'PSP_CLEARING'],
};

export interface PostingLine { account: string; debit: number; credit: number }

/**
 * I10 and the provider-isolation half of I9: when a transaction debits provider money, every credit must be an allowed destination of one of the debited families, and every
 * provider-scoped account in the transaction names the SAME provider. Pure; throws RecoveryLedgerError('FLOW_FORBIDDEN' | 'PROVIDER_MIXED').
 */
export function assertFlows(postings: readonly PostingLine[]): void {
  const sources = new Set<string>();
  for (const p of postings) if (p.debit > 0) { const f = parseAccount(p.account).family; if (PROVIDER_MONEY.has(f)) sources.add(f); }
  if (sources.size > 0) {
    const allowed = new Set<string>();
    for (const s of sources) for (const d of FLOWS[s] ?? []) allowed.add(d);
    for (const p of postings) {
      if (p.credit <= 0) continue;
      const f = parseAccount(p.account).family;
      if (!allowed.has(f)) throw new RecoveryLedgerError('FLOW_FORBIDDEN', `a debit of provider money may not be credited to ${f}`);
    }
  }
  const providers = new Set<string>();
  for (const p of postings) { const pr = providerOf(p.account); if (pr !== null) providers.add(pr); }
  if (providers.size > 1) throw new RecoveryLedgerError('PROVIDER_MIXED', 'a transaction may name only one provider');
}
