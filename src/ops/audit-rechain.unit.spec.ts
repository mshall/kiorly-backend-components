import { auditChain } from '@kiorly/engines';
import { LEGACY_ORG, NEW_ORG, rechainAudit, restoreAuditBackup, scrubLegacy, toChainRow, type AuditRow, type Checkpoint, type RechainState, type RechainStore } from './audit-rechain';

/** In-memory store with the same atomic-segment semantics as the Prisma store. */
class MemStore implements RechainStore {
  rowsById = new Map<string, AuditRow>();
  cps: Array<Checkpoint & { org: string }> = [];
  state: RechainState = { status: 'NONE', doneSeq: 0, anchorTip: null, anchorRows: null };
  backupRows = new Map<string, AuditRow>();
  backupCps: Array<Checkpoint & { org: string }> = [];
  writes = 0;
  async getState() { return { ...this.state }; }
  async setState(s: RechainState) { this.state = { ...s }; }
  async backup() {
    for (const r of this.rowsById.values()) if (JSON.stringify(r).toLowerCase().includes(LEGACY_ORG) && !this.backupRows.has(r.id)) this.backupRows.set(r.id, structuredClone(r));
    if (!this.backupCps.length) this.backupCps = this.cps.map((c) => ({ ...c }));
  }
  async checkpoints() { return [...this.cps].sort((a, b) => a.seq - b.seq).map(({ org: _o, ...c }) => c); }
  private sorted() { return [...this.rowsById.values()].sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : 1)); }
  async *rows(after: auditChain.Cursor | null, upTo: auditChain.Cursor | null) {
    const gt = (r: AuditRow, c: auditChain.Cursor) => r.createdAt > c.at || (r.createdAt.getTime() === c.at.getTime() && r.id > c.id);
    for (const r of this.sorted()) { if (after && !gt(r, after)) continue; if (upTo && gt(r, upTo)) continue; yield structuredClone(r); }
  }
  async applySegment(seq: number, changed: AuditRow[], cp: Checkpoint) {
    this.writes++;
    for (const r of changed) this.rowsById.set(r.id, r);
    const i = this.cps.findIndex((c) => c.seq === seq);
    this.cps[i] = { ...cp, org: NEW_ORG };
    this.state = { ...this.state, doneSeq: seq };
  }
  async applyRows(changed: AuditRow[]) { for (const r of changed) this.rowsById.set(r.id, r); }
  async restore() {
    for (const r of this.backupRows.values()) this.rowsById.set(r.id, structuredClone(r));
    this.cps = this.backupCps.map((c) => ({ ...c }));
    this.state = { status: 'NONE', doneSeq: 0, anchorTip: null, anchorRows: null };
  }
  asAuditStore(orgId: string): auditChain.AuditStore {
    const self = this;
    return {
      checkpoints: async (o) => (await self.cpsOf(o)),
      latestCheckpoint: async (o) => { const l = await self.cpsOf(o); return l[l.length - 1] ?? null; },
      rows: (o, after, upTo) => (async function* () { for await (const r of self.rows(after, upTo)) yield toChainRow(r, o); })(),
      insertCheckpoint: async (o, cp) => { if (self.cps.some((c) => c.org === o && c.seq === cp.seq)) return 'CONFLICT'; self.cps.push({ ...cp, org: o }); return 'CREATED'; },
    };
  }
  private async cpsOf(o: string) { return this.cps.filter((c) => c.org === o).sort((a, b) => a.seq - b.seq).map(({ org: _o, ...c }) => c); }
}

const T0 = Date.UTC(2027, 0, 1);
/** 12 rows, 3 sealed segments of 4 rows, 3 unsealed tail rows; legacy tokens in actor, action, resource, resourceId and nested metadata; ids and timestamps untouched by design. */
async function build(): Promise<MemStore> {
  const s = new MemStore();
  const mk = (i: number): AuditRow => ({
    id: `a${String(i).padStart(3, '0')}`, createdAt: new Date(T0 + i * 1000),
    actor: i % 3 === 0 ? 'staff@kiorex.com' : `user_${i}`, action: i % 2 === 0 ? 'kiorex.flag.set' : 'booking.created', resource: i % 4 === 0 ? 'KiorexOrder' : 'Booking', resourceId: i % 5 === 0 ? null : `res_${i}`,
    metadata: i % 2 === 0 ? { note: 'Kiorex ops', nested: { host: 'api.kiorex.com', list: ['KIORLY_OPS', 'x'] }, n: i } : { n: i },
  });
  for (let i = 1; i <= 15; i++) s.rowsById.set(mk(i).id, mk(i));
  const store = s.asAuditStore(LEGACY_ORG);
  for (let k = 0; k < 3; k++) { const r = await auditChain.sealAudit(store, LEGACY_ORG, { marginMs: 0, now: () => new Date(T0 + (k * 4 + 4) * 1000 + 500) }); expect(r.sealed).toBe(true); }
  return s;
}
const text = (s: MemStore) => JSON.stringify([...s.rowsById.values(), ...s.cps]);

describe('audit hash chain re-chain (brand cutover)', () => {
  it('scrubLegacy is deep, case-preserving and idempotent', () => {
    const v = { a: 'Kiorex x KIORLY_OPS kiorex.com', b: [{ kiorexKey: 'KiorexWidget' }], n: 3, z: null };
    const o = scrubLegacy(v);
    expect(JSON.stringify(o)).not.toMatch(/kiorex/i);
    expect(o).toEqual({ a: 'Kiorly x KIORLY_OPS kiorly.com', b: [{ kiorlyKey: 'KiorlyWidget' }], n: 3, z: null });
    expect(scrubLegacy(o)).toEqual(o);
  });

  it('verification passes before, the re-chain yields a valid chain with no legacy token, rows keep order, ids, timestamps', async () => {
    const s = await build();
    expect((await auditChain.verifyAudit(s.asAuditStore(LEGACY_ORG), LEGACY_ORG)).ok).toBe(true);
    expect(text(s)).toMatch(/kiorex/i);
    const ids = [...s.rowsById.keys()], times = [...s.rowsById.values()].map((r) => r.createdAt.getTime()), actorsPlain = [...s.rowsById.values()].filter((r) => r.actor.startsWith('user_')).map((r) => r.actor);
    const res = await rechainAudit(s);
    expect(res).toMatchObject({ noop: false, segments: 3, verified: true });
    expect(res.anchorRows).toBe(12);
    expect(res.anchorTip).toBe(s.backupCps[2]!.chainHash); // the pre-rewrite anchor is the OLD tip
    expect(text(s)).not.toMatch(/kiorex/i);
    expect([...s.rowsById.keys()]).toEqual(ids);
    expect([...s.rowsById.values()].map((r) => r.createdAt.getTime())).toEqual(times);
    expect([...s.rowsById.values()].filter((r) => r.actor.startsWith('user_')).map((r) => r.actor)).toEqual(actorsPlain);
    const v = await auditChain.verifyAudit(s.asAuditStore(NEW_ORG), NEW_ORG);
    expect(v).toMatchObject({ ok: true, checkpoints: 3, sealedRows: 12, unsealedRows: 3 });
    expect(s.cps[2]!.chainHash).not.toBe(s.backupCps[2]!.chainHash);
    // a new seal on top of the re-chained log still works
    const seal = await auditChain.sealAudit(s.asAuditStore(NEW_ORG), NEW_ORG, { marginMs: 0, now: () => new Date(T0 + 99_000) });
    expect(seal).toMatchObject({ sealed: true, seq: 4, rows: 3 });
    expect((await auditChain.verifyAudit(s.asAuditStore(NEW_ORG), NEW_ORG)).ok).toBe(true);
  });

  it('a partial run resumes where it stopped and ends in the same valid chain as an uninterrupted run', async () => {
    const full = await build(); await rechainAudit(full);
    const part = await build();
    const first = await rechainAudit(part, { stopAfterSegments: 1 });
    expect(first).toMatchObject({ verified: false, segments: 1 });
    expect(part.state).toMatchObject({ status: 'RUNNING', doneSeq: 1 });
    const second = await rechainAudit(part);
    expect(second).toMatchObject({ noop: false, segments: 2, verified: true });
    expect(part.cps.map((c) => c.chainHash)).toEqual(full.cps.map((c) => c.chainHash));
    expect(text(part)).not.toMatch(/kiorex/i);
    expect(part.state.status).toBe('COMPLETE');
  });

  it('running twice is a no-op (no writes, identical hashes)', async () => {
    const s = await build(); await rechainAudit(s);
    const hashes = s.cps.map((c) => c.chainHash), writes = s.writes, snapshot = text(s);
    const again = await rechainAudit(s);
    expect(again).toMatchObject({ noop: true, rowsRewritten: 0, segments: 0 });
    expect(s.writes).toBe(writes); expect(s.cps.map((c) => c.chainHash)).toEqual(hashes); expect(text(s)).toBe(snapshot);
  });

  it('even with the progress marker lost, re-running changes nothing (rewrite is idempotent)', async () => {
    const s = await build(); await rechainAudit(s);
    const hashes = s.cps.map((c) => c.chainHash);
    s.state = { status: 'NONE', doneSeq: 0, anchorTip: null, anchorRows: null };
    // the chain is now labelled with the new org only, so the old-org pre-check finds no checkpoints and re-seals nothing: the run must not corrupt it
    await rechainAudit(s).catch(() => undefined);
    expect(s.cps.map((c) => c.chainHash)).toEqual(hashes);
    expect((await auditChain.verifyAudit(s.asAuditStore(NEW_ORG), NEW_ORG)).ok).toBe(true);
  });

  it('tampering is still detected after the re-chain (edit, delete, back-dated insert)', async () => {
    for (const tamper of [
      (s: MemStore) => { const r = s.rowsById.get('a002')!; s.rowsById.set(r.id, { ...r, action: 'forged' }); },
      (s: MemStore) => { s.rowsById.delete('a003'); },
      (s: MemStore) => { s.rowsById.set('a001b', { id: 'a001b', createdAt: new Date(T0 + 1500), actor: 'x', action: 'y', resource: 'z', resourceId: null, metadata: null }); },
    ]) {
      const s = await build(); await rechainAudit(s);
      tamper(s);
      const v = await auditChain.verifyAudit(s.asAuditStore(NEW_ORG), NEW_ORG);
      expect(v.ok).toBe(false); expect(v.failures.length).toBeGreaterThan(0);
    }
  });

  it('refuses to re-chain a chain that does not verify, and touches nothing', async () => {
    const s = await build();
    const r = s.rowsById.get('a002')!; s.rowsById.set(r.id, { ...r, action: 'forged' });
    const before = text(s);
    await expect(rechainAudit(s)).rejects.toThrow(/does not verify before/);
    expect(text(s)).toBe(before); expect(s.writes).toBe(0);
  });

  it('rollback restores the old rows and the old chain, and it verifies again', async () => {
    const s = await build(); const before = text(s); const oldHashes = s.cps.map((c) => c.chainHash);
    await rechainAudit(s);
    const rb = await restoreAuditBackup(s);
    expect(rb.verified).toBe(true);
    expect(text(s)).toBe(before);
    expect(s.cps.map((c) => c.chainHash)).toEqual(oldHashes);
    // and the re-chain can be run again after a rollback
    expect((await rechainAudit(s)).verified).toBe(true);
  });
});
