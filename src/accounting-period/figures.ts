import { createHash } from 'node:crypto';
import { auditChain } from '@kiorly/engines';
import type { ClosedFiguresPayload, LedgerWindow } from './types';

/** The frozen figures of a window: per account and currency, sorted, integers only. Entry detail never enters (no ids beyond the highest transaction id). */
export function figuresOf(w: LedgerWindow): ClosedFiguresPayload {
  const accounts = [...w.accounts].map((a) => ({ account: a.account, currency: a.currency, debitMinor: a.debitMinor, creditMinor: a.creditMinor, entryCount: a.entryCount }))
    .sort((a, b) => (a.currency < b.currency ? -1 : a.currency > b.currency ? 1 : a.account < b.account ? -1 : a.account > b.account ? 1 : 0));
  return { accounts, txCount: w.txCount, maxTxId: w.maxTxId };
}
/** The fingerprint a close stores and every later reconciliation compares against (drift = a different fingerprint for the same closed window). */
export const figuresFingerprint = (f: ClosedFiguresPayload): string => createHash('sha256').update(auditChain.stableJson(f)).digest('hex');
