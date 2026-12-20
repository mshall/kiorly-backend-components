import { auditChain } from '@kiorly/engines';

/**
 * One-shot RE-CHAIN of the whole-log audit chain for the brand cutover (founder decision, 20 Dec 2026): every legacy brand token in the audit rows is rewritten and the hash chain is
 * recomputed end to end, so no row and no checkpoint carries the old word and verification passes on the new chain.
 *
 * Guarantees (all covered by audit-rechain.unit.spec.ts on a synthetic multi-row chain):
 *  - ordering, timestamps, ids and actors are preserved; only legacy brand tokens inside text values change (case-preserving);
 *  - the OLD chain is verified first (a broken chain is never re-chained), and a backup of every row it changes plus every old checkpoint is taken BEFORE the first write
 *    together with an anchor (old tip hash and row count): `restoreAuditBackup` puts the old chain back and it verifies again;
 *  - each sealed segment is rewritten and its checkpoint recomputed in ONE atomic store call, progress is recorded per segment, so a crashed run RESUMES where it stopped;
 *  - running it again after completion is a no-op; running a clean chain through it changes nothing;
 *  - tampering after the re-chain is still detected by auditChain.verifyAudit (same engine, same seal).
 * TODO-REMOVE: delete this file and its CLI after the TEST cutover is verified (the old word is only named here because this tool exists to remove it).
 */
export const LEGACY_ORG = 'kiorex';
export const NEW_ORG = 'kiorly';

const swap = (s: string) => s.replace(/kiorex/gi, (m) => (m === m.toUpperCase() ? 'KIORLY' : m[0] === m[0]!.toUpperCase() ? 'Kiorly' : 'kiorly'));

/** Deep, case-preserving replacement of the legacy token inside every string (object keys included). Anything that is not text is returned unchanged. */
export function scrubLegacy<T>(v: T): T {
  if (typeof v === 'string') return swap(v) as unknown as T;
  if (Array.isArray(v)) return v.map(scrubLegacy) as unknown as T;
  if (v && typeof v === 'object' && !(v instanceof Date)) return Object.fromEntries(Object.entries(v as Record<string, unknown>).map(([k, x]) => [swap(k), scrubLegacy(x)])) as T;
  return v;
}

export interface AuditRow { id: string; actor: string; action: string; resource: string; resourceId: string | null; metadata: unknown; createdAt: Date }
export type Checkpoint = auditChain.Checkpoint;
export type RechainState = { status: 'NONE' | 'RUNNING' | 'COMPLETE'; doneSeq: number; anchorTip: string | null; anchorRows: number | null };

export interface RechainStore {
  getState(): Promise<RechainState>;
  setState(s: RechainState): Promise<void>;
  /** Idempotent: copies every row the scrub would change, and every checkpoint, once. */
  backup(): Promise<void>;
  /** Checkpoints in seq order, whichever org label they currently carry. */
  checkpoints(): Promise<Checkpoint[]>;
  /** Rows strictly after `after` up to and including `upTo` (null = unbounded), ordered by (createdAt, id). */
  rows(after: auditChain.Cursor | null, upTo: auditChain.Cursor | null): AsyncIterable<AuditRow>;
  /** ONE atomic write: the rewritten rows, the recomputed checkpoint (relabelled to the new org) and the progress marker. */
  applySegment(seq: number, changedRows: AuditRow[], cp: Checkpoint): Promise<void>;
  /** Rewrites rows (idempotent) outside any sealed segment. */
  applyRows(changedRows: AuditRow[]): Promise<void>;
  /** Puts back the backed-up rows and checkpoints (old labels) and resets the progress marker. */
  restore(): Promise<void>;
  /** An engine store view over the chain labelled `orgId`, for verifyAudit. */
  asAuditStore(orgId: string): auditChain.AuditStore;
}

export const toChainRow = (r: AuditRow, orgId: string): auditChain.ChainRow => ({ id: r.id, orgId, actorId: r.actor, action: r.action, entityType: r.resource, entityId: r.resourceId ?? '', meta: r.metadata ?? null, at: r.createdAt });
export const scrubRow = (r: AuditRow): AuditRow => ({ ...r, actor: scrubLegacy(r.actor), action: scrubLegacy(r.action), resource: scrubLegacy(r.resource), resourceId: r.resourceId === null ? null : scrubLegacy(r.resourceId), metadata: scrubLegacy(r.metadata ?? null) });
const sameRow = (a: AuditRow, b: AuditRow) => auditChain.canonicalRow(toChainRow(a, '')) === auditChain.canonicalRow(toChainRow(b, ''));

export type RechainResult = { noop: boolean; segments: number; rowsRewritten: number; verified: boolean; anchorTip: string | null; anchorRows: number | null; failures: unknown[] };

export async function rechainAudit(store: RechainStore, opts: { stopAfterSegments?: number } = {}): Promise<RechainResult> {
  let st = await store.getState();
  if (st.status === 'COMPLETE') return { noop: true, segments: 0, rowsRewritten: 0, verified: true, anchorTip: st.anchorTip, anchorRows: st.anchorRows, failures: [] };

  if (st.status === 'NONE') {
    // never re-chain a chain that does not verify: the result would hide the tampering
    const before = await auditChain.verifyAudit(store.asAuditStore(LEGACY_ORG), LEGACY_ORG);
    if (!before.ok) throw new Error(`audit chain does not verify before the re-chain: ${JSON.stringify(before.failures)}`);
    const cps = await store.checkpoints();
    await store.backup();
    st = { status: 'RUNNING', doneSeq: 0, anchorTip: cps.length ? cps[cps.length - 1]!.chainHash : auditChain.GENESIS, anchorRows: before.sealedRows };
    await store.setState(st);
  }

  const cps = await store.checkpoints();
  let segments = 0, rowsRewritten = 0;
  let prevUpTo: auditChain.Cursor | null = null;
  let prevHash = auditChain.GENESIS;
  for (const cp of cps) {
    if (cp.seq <= st.doneSeq) { prevUpTo = { at: cp.upToAt, id: cp.upToId }; prevHash = cp.chainHash; continue; } // already rewritten in an earlier run: its hash is the new one
    if (opts.stopAfterSegments !== undefined && segments >= opts.stopAfterSegments) break; // test hook: simulate a crash between segments
    let h = prevHash, n = 0;
    const changed: AuditRow[] = [];
    for await (const r of store.rows(prevUpTo, { at: cp.upToAt, id: cp.upToId })) {
      const s = scrubRow(r);
      if (!sameRow(r, s)) changed.push(s);
      h = auditChain.chainStep(h, toChainRow(s, NEW_ORG));
      n++;
    }
    if (n !== cp.rowCount) throw new Error(`segment ${cp.seq}: expected ${cp.rowCount} rows, found ${n}; the chain was not touched`);
    await store.applySegment(cp.seq, changed, { ...cp, chainHash: h, prevChainHash: prevHash });
    st = { ...st, doneSeq: cp.seq };
    rowsRewritten += changed.length; segments++;
    prevUpTo = { at: cp.upToAt, id: cp.upToId }; prevHash = h;
  }
  if (opts.stopAfterSegments !== undefined && segments >= opts.stopAfterSegments && st.doneSeq < (cps[cps.length - 1]?.seq ?? 0)) {
    return { noop: false, segments, rowsRewritten, verified: false, anchorTip: st.anchorTip, anchorRows: st.anchorRows, failures: [] };
  }

  // rows after the last seal carry no hash yet: rewrite their text so the next seal covers clean rows only
  const tail: AuditRow[] = [];
  for await (const r of store.rows(prevUpTo, null)) { const s = scrubRow(r); if (!sameRow(r, s)) tail.push(s); }
  if (tail.length) { await store.applyRows(tail); rowsRewritten += tail.length; }

  const after = await auditChain.verifyAudit(store.asAuditStore(NEW_ORG), NEW_ORG);
  if (!after.ok) throw new Error(`audit chain does not verify after the re-chain (restore from the backup): ${JSON.stringify(after.failures)}`);
  await store.setState({ ...st, status: 'COMPLETE' });
  return { noop: false, segments, rowsRewritten, verified: true, anchorTip: st.anchorTip, anchorRows: st.anchorRows, failures: [] };
}

/** Rollback: the old rows and old checkpoints come back byte for byte and the old chain verifies again under the old org label. */
export async function restoreAuditBackup(store: RechainStore): Promise<{ verified: boolean; failures: unknown[] }> {
  await store.restore();
  const v = await auditChain.verifyAudit(store.asAuditStore(LEGACY_ORG), LEGACY_ORG);
  return { verified: v.ok, failures: v.failures };
}
