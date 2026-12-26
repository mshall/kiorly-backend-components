import { AUDIT_OWNER_CONSUMER, AUDIT_RECORDED_EVENT, AuditEventInvalidError, AuditRow, toEventData } from './audit-event.contract';
import { applyAuditEvent, registerAuditOwner } from './audit-owner-apply';
import { auditModelOverrides } from './with-audit-outbox';
import { consumeOnce } from '../outbox/data-split/cross-db-events';
import { OwnerDb, ProducerDb, chainHeads, rng, shuffle } from './audit-fakes.testutil';

const TENANTS = ['t0', 't1', 't2', 't3', 't4'];
const m = auditModelOverrides({ ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE', parentOf: (s: any) => s.$parent });

/** Produce N audit events through the real extension code and return the committed outbox rows plus the ground-truth rows. */
async function produce(n: number) {
  const db = new ProducerDb(); const truth: AuditRow[] = [];
  let tick = 0;
  for (let i = 0; i < n; i++) {
    await db.$transaction(async (tx) => {
      const row: any = await m.create.call({ $parent: tx }, { data: { tenantId: TENANTS[i % 5], action: 'a', resource: 'R', resourceId: `r${i}`, metadata: { i }, createdAt: new Date(Date.UTC(2026, 11, 27, 0, 0, 0) + (tick++ % 40) * 1000) } });
      truth.push(row);
    });
  }
  return { rows: db.outbox, truth };
}
const deliver = (owner: OwnerDb, ev: any) => consumeOnce(owner as any, { consumer: AUDIT_OWNER_CONSUMER, eventId: ev.id, sourceDb: 'MARKETPLACE', type: ev.type, data: ev.payload.data }, applyAuditEvent as any);

describe('owner apply (T4 replay, T5 two idempotency layers, T6 chain, T7 tamper, T9 poison)', () => {
  const N = 1000;
  let produced: Awaited<ReturnType<typeof produce>>;
  beforeAll(async () => { produced = await produce(N); });

  it('T4: every event delivered twice, shuffled, 8 concurrent appliers: owner rows = events, duplicates 0, ids and createdAt kept', async () => {
    const owner = new OwnerDb();
    const queue = shuffle([...produced.rows, ...produced.rows], rng(7));
    let next = 0; const outcomes: string[] = [];
    await Promise.all(Array.from({ length: 8 }, async () => { for (;;) { const i = next++; if (i >= queue.length) return; outcomes.push(await deliver(owner, queue[i])); await Promise.resolve(); } }));
    expect(queue.length).toBe(2 * N); expect(owner.audit.size).toBe(N);
    expect(outcomes.filter((o) => o === 'APPLIED').length).toBe(N); expect(outcomes.filter((o) => o === 'DUPLICATE').length).toBe(N);
    for (const t of produced.truth) { const r = owner.audit.get(t.id)!; expect(r).toBeDefined(); expect(r.createdAt.getTime()).toBe(t.createdAt.getTime()); }
  });

  it('T5: either layer alone is idempotent (purged inbox, redelivery: still one row; row already present: inbox does not duplicate)', async () => {
    const owner = new OwnerDb(); const ev = produced.rows[0];
    expect(await deliver(owner, ev)).toBe('APPLIED');
    owner.inbox.clear(); // inbox purge: the primary-key layer must hold
    expect(await deliver(owner, ev)).toBe('APPLIED');
    expect(owner.audit.size).toBe(1);
    // handler on its own, twice, no inbox at all: ON CONFLICT (id) DO NOTHING
    const tx = { auditLog: { createMany: async (a: any) => (owner as any).$transaction((t: any) => t.auditLog.createMany(a)) } };
    const r1 = await applyAuditEvent(tx, { eventId: 'x', type: AUDIT_RECORDED_EVENT, sourceDb: 'MARKETPLACE', data: ev.payload.data });
    expect(r1.inserted).toBe(0); expect(owner.audit.size).toBe(1);
  });

  it('T6: per-tenant head digest and row count equal the ground truth after in-order, shuffled and duplicated apply', async () => {
    const truth = chainHeads(produced.truth);
    expect(Object.keys(truth).sort()).toEqual(TENANTS);
    for (const order of [produced.rows, shuffle(produced.rows, rng(11)), shuffle([...produced.rows, ...produced.rows], rng(13))]) {
      const owner = new OwnerDb();
      for (const ev of order) await deliver(owner, ev);
      expect(chainHeads(owner.audit.values())).toEqual(truth);
    }
  });

  it('T6b: kill at 60 percent (an apply that throws rolls back its inbox row), then full replay: same heads, duplicates 0', async () => {
    const owner = new OwnerDb(); const cut = Math.floor(produced.rows.length * 0.6);
    for (const ev of produced.rows.slice(0, cut)) await deliver(owner, ev);
    await expect(consumeOnce(owner as any, { consumer: AUDIT_OWNER_CONSUMER, eventId: produced.rows[cut].id, sourceDb: 'MARKETPLACE', type: AUDIT_RECORDED_EVENT, data: produced.rows[cut].payload.data }, async (tx: any, e: any) => { await applyAuditEvent(tx, e); throw new Error('killed mid-transaction'); })).rejects.toThrow('killed');
    expect(owner.audit.size).toBe(cut); // the half-applied transaction left nothing behind
    for (const ev of produced.rows) await deliver(owner, ev);
    expect(owner.audit.size).toBe(N); expect(chainHeads(owner.audit.values())).toEqual(chainHeads(produced.truth));
  });

  it('T7: one altered owner row changes exactly that tenant\'s head', async () => {
    const owner = new OwnerDb(); for (const ev of produced.rows) await deliver(owner, ev);
    const victim = [...owner.audit.values()][500]; owner.audit.set(victim.id, { ...victim, action: 'tampered' });
    const got = chainHeads(owner.audit.values()); const want = chainHeads(produced.truth);
    expect(TENANTS.filter((t) => got[t].head !== want[t].head)).toEqual([victim.tenantId]);
  });

  it('T9: a poison payload throws (never skipped), leaves no inbox row and no audit row, and a valid event still applies after it', async () => {
    const owner = new OwnerDb(); const good = produced.rows[0];
    const poison = (data: unknown) => consumeOnce(owner as any, { consumer: AUDIT_OWNER_CONSUMER, eventId: 'p', sourceDb: 'MARKETPLACE', type: AUDIT_RECORDED_EVENT, data }, applyAuditEvent as any);
    const bad = JSON.parse(JSON.stringify(good.payload.data));
    for (const broken of [null, { v: 1 }, { ...bad, row: { ...bad.row, id: '' } }, { ...bad, row: { ...bad.row, tenantId: undefined } }, { ...bad, row: { ...bad.row, createdAt: 'x' } }]) {
      await expect(poison(broken)).rejects.toBeInstanceOf(AuditEventInvalidError);
    }
    expect(owner.audit.size).toBe(0); expect(owner.inbox.size).toBe(0);
    expect(await deliver(owner, good)).toBe('APPLIED');
  });

  it('registerAuditOwner subscribes the one event type on the owner database with the default consumer', () => {
    const subs: any[] = []; registerAuditOwner({ subscribe: (s) => { subs.push(s); } }, { ownerDb: 'PLATFORM' });
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ type: AUDIT_RECORDED_EVENT, consumer: AUDIT_OWNER_CONSUMER, db: 'PLATFORM' });
    expect(typeof subs[0].handler).toBe('function');
  });

  it('the apply never mints id or createdAt: the inserted row equals the event row field by field', async () => {
    const seen: any[] = []; const row = produced.truth[0];
    await applyAuditEvent({ auditLog: { createMany: async (a: any) => { seen.push(a); return { count: 1 }; } } }, { eventId: 'e', type: AUDIT_RECORDED_EVENT, sourceDb: 'MARKETPLACE', data: toEventData(row) });
    expect(seen[0].skipDuplicates).toBe(true); expect(seen[0].data).toEqual([row]);
  });
});
