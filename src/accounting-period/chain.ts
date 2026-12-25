import { auditChain } from '@kiorly/engines';
import type { AuditRow } from './types';

/** The first link of every ledger's chain (the engines audit chain constant: one implementation, no second hash scheme). */
export const GENESIS: string = auditChain.GENESIS;

type Draft = Omit<AuditRow, 'hashPrev' | 'hash' | 'seq'>;

const chainRow = (r: Omit<AuditRow, 'hash' | 'hashPrev'>) => ({
  id: r.id,
  orgId: r.tenantId,
  actorId: r.actorId,
  action: `period.${r.kind}`,
  entityType: 'AccountingPeriod',
  entityId: r.periodId ?? r.ledgerId,
  meta: { seq: r.seq, ledgerId: r.ledgerId, event: r.event, from: r.fromState, to: r.toState, code: r.code, role: r.actorRole, reason: r.reason, key: r.idempotencyKey, fingerprint: r.fingerprint, version: r.version, extra: r.meta },
  at: new Date(r.atMs),
});

/** Seal one decision onto the ledger's chain: seq follows the previous row, the hash covers the previous hash and every field of the row. */
export function sealRow(prev: AuditRow | null, d: Draft): AuditRow {
  const seq = (prev?.seq ?? 0) + 1;
  const hashPrev = prev?.hash ?? GENESIS;
  const hash = auditChain.chainStep(hashPrev, chainRow({ ...d, seq }));
  return { ...d, seq, hashPrev, hash };
}

export type ChainVerdict = { ok: true; rows: number } | { ok: false; brokenAtSeq: number; reason: 'SEQ_GAP' | 'PREV_HASH' | 'HASH' };
/** Recompute every link. A missing, reordered, edited or re-hashed-without-the-predecessor row is reported at its sequence number. */
export function verifyChain(rows: readonly AuditRow[]): ChainVerdict {
  let prevHash = GENESIS;
  let prevSeq = 0;
  for (const r of [...rows].sort((a, b) => a.seq - b.seq)) {
    if (r.seq !== prevSeq + 1) return { ok: false, brokenAtSeq: r.seq, reason: 'SEQ_GAP' };
    if (r.hashPrev !== prevHash) return { ok: false, brokenAtSeq: r.seq, reason: 'PREV_HASH' };
    if (auditChain.chainStep(prevHash, chainRow(r)) !== r.hash) return { ok: false, brokenAtSeq: r.seq, reason: 'HASH' };
    prevHash = r.hash;
    prevSeq = r.seq;
  }
  return { ok: true, rows: rows.length };
}
