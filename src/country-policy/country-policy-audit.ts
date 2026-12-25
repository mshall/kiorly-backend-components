import { createHash } from 'node:crypto';

/** The append-only, hash-chained audit log for everything that is not a version lifecycle event (those carry the core's own chain). */
export const AUDIT_GENESIS = '0'.repeat(64);
export function canonicalJson(v: unknown): string {
  if (v === undefined) return 'null';
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(',')}]`;
  const o = v as Record<string, unknown>;
  return `{${Object.keys(o).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(o[k])}`).join(',')}}`;
}
export interface AuditEntry { chainKey: string; seq: number; subjectType: string; subjectId: string; event: string; actorId: string; actorRole: string; reasonCode: string; reasonText: string; at: string; detail: unknown }
export const auditHash = (prev: string, e: AuditEntry): string =>
  createHash('sha256').update(prev).update('\n').update(canonicalJson([e.chainKey, e.seq, e.subjectType, e.subjectId, e.event, e.actorId, e.actorRole, e.reasonCode, e.reasonText, new Date(e.at).toISOString(), e.detail])).digest('hex');
export function verifyAuditChain(rows: readonly (AuditEntry & { prevHash: string; hash: string })[]): { seq: number; reason: 'SEQ_GAP' | 'PREV_HASH' | 'HASH' } | null {
  let prev = AUDIT_GENESIS; let expect = 1;
  for (const r of [...rows].sort((a, b) => a.seq - b.seq)) {
    if (r.seq !== expect) return { seq: r.seq, reason: 'SEQ_GAP' };
    if (r.prevHash !== prev) return { seq: r.seq, reason: 'PREV_HASH' };
    if (auditHash(r.prevHash, r) !== r.hash) return { seq: r.seq, reason: 'HASH' };
    prev = r.hash; expect += 1;
  }
  return null;
}
/** Opaque references only (ids, never text): keeps opinion text and personal data out of the store. */
export const OPAQUE_REF = /^[A-Za-z0-9][A-Za-z0-9_.:#/-]{5,127}$/;
export const isOpaqueRef = (s: unknown): s is string => typeof s === 'string' && OPAQUE_REF.test(s);
