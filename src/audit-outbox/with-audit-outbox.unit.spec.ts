import fs from 'node:fs';
import path from 'node:path';
import { AUDIT_AGGREGATE_TYPE, AUDIT_RECORDED_EVENT, parseAuditEvent } from './audit-event.contract';
import { AuditOutboxDuplicateError, auditModelOverrides, resolveAuditOutboxMode, withAuditOutbox } from './with-audit-outbox';
import { ProducerDb } from './audit-fakes.testutil';

const parentOf = (self: any) => self.$parent;
const mk = (extra: Record<string, unknown> = {}) => auditModelOverrides({ ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE', parentOf, ...extra });
const data = (i: number) => ({ tenantId: `t${i % 5}`, actorId: `u${i}`, action: 'x.y', resource: 'Invoice', resourceId: `inv${i}`, metadata: { i } });

describe('withAuditOutbox mode switch (T11, default off)', () => {
  it('mode is off when unset or empty; "outbox" is the only other value; a typo throws', () => {
    expect(resolveAuditOutboxMode(undefined)).toBe('off'); expect(resolveAuditOutboxMode('')).toBe('off'); expect(resolveAuditOutboxMode(' OFF ')).toBe('off');
    expect(resolveAuditOutboxMode('Outbox')).toBe('outbox');
    for (const bad of ['on', 'passthrough', 'true', '1']) expect(() => resolveAuditOutboxMode(bad)).toThrow(/must be "off" or "outbox"/);
  });

  it('off returns the SAME base client and never calls $extends (no behaviour change)', () => {
    const base = { $extends: jest.fn() };
    const prev = process.env.AUDIT_OUTBOX_MODE; delete process.env.AUDIT_OUTBOX_MODE;
    try {
      expect(withAuditOutbox(base)).toBe(base);
      expect(withAuditOutbox(base, { mode: 'off', ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE' })).toBe(base);
      process.env.AUDIT_OUTBOX_MODE = 'off';
      expect(withAuditOutbox(base)).toBe(base);
    } finally { if (prev === undefined) delete process.env.AUDIT_OUTBOX_MODE; else process.env.AUDIT_OUTBOX_MODE = prev; }
    expect(base.$extends).not.toHaveBeenCalled();
  });

  it('off with a local base: auditLog.create still writes the local row (rollback switch)', async () => {
    const db = new ProducerDb();
    const base: any = { $extends: jest.fn(), auditLog: { create: async () => { db.localAuditRows++; } } };
    const c = withAuditOutbox(base, { mode: 'off' });
    await c.auditLog.create({ data: {} });
    expect(db.localAuditRows).toBe(1);
  });

  it('outbox mode extends only the auditLog model with create and createMany, named audit-outbox', () => {
    const base = { $extends: jest.fn((ext: any) => ({ extended: ext })) };
    const out: any = withAuditOutbox(base, { mode: 'outbox', ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE' });
    const ext = out.extended;
    expect(ext.name).toBe('audit-outbox');
    expect(Object.keys(ext.model)).toEqual(['auditLog']);
    expect(Object.keys(ext.model.auditLog).sort()).toEqual(['create', 'createMany']);
  });

  it('outbox mode refuses a missing owner or source database and an owner equal to the source', () => {
    const base = { $extends: jest.fn() };
    expect(() => withAuditOutbox(base, { mode: 'outbox' })).toThrow(/needs ownerDb and sourceDb/);
    expect(() => withAuditOutbox(base, { mode: 'outbox', ownerDb: 'PLATFORM', sourceDb: 'PLATFORM' })).toThrow(/must differ/);
    expect(base.$extends).not.toHaveBeenCalled();
  });
});

describe('T2 atomicity: outbox row commits and rolls back with the business row (fixture, 1000 transactions, 8 workers)', () => {
  it('events lost 0, business rows without event 0, events without business row 0, local AuditLog writes 0', async () => {
    const db = new ProducerDb();
    const m = mk();
    const N = 1000; const ids: Record<number, string> = {}; const committed = new Set<number>(); let expectedEvents = 0;
    let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++; if (i >= N) return;
        try {
          await db.$transaction(async (tx) => {
            tx.invoices.push(`inv${i}`);
            if (i % 11 === 0) {
              const r = await m.createMany.call({ $parent: tx }, { data: [data(i), data(i), data(i)] });
              expect(r.count).toBe(3);
            } else {
              const row: any = await m.create.call({ $parent: tx }, { data: data(i) });
              ids[i] = row.id;
            }
            await Promise.resolve(); // yield: interleave with the other workers
            if (i % 7 === 0) throw new Error('business failure after the audit call');
          });
          committed.add(i); expectedEvents += i % 11 === 0 ? 3 : 1;
        } catch (e) { expect((e as Error).message).toMatch(/business failure/); }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    expect(committed.size).toBeGreaterThan(800); expect(committed.size).toBeLessThan(N);
    expect(db.invoices.length).toBe(committed.size);
    expect(db.outbox.length).toBe(expectedEvents);
    expect(db.localAuditRows).toBe(0);
    // every event belongs to a committed business row (events without a business row: 0) and every committed business row has its event(s)
    const invoiceIds = new Set(db.invoices);
    const resourceIds = db.outbox.map((o) => parseAuditEvent(o.payload.data).resourceId as string);
    for (const rid of resourceIds) expect(invoiceIds.has(rid)).toBe(true);
    for (const inv of invoiceIds) expect(resourceIds.includes(inv)).toBe(true);
    for (const o of db.outbox) {
      expect(o.type).toBe(AUDIT_RECORDED_EVENT); expect(o.aggregateType).toBe(AUDIT_AGGREGATE_TYPE); expect(o.target).toBe('DB:PLATFORM');
      expect(o.payload).toMatchObject({ sourceDb: 'MARKETPLACE', targets: ['PLATFORM'] });
      expect(o.aggregateId).toBe(parseAuditEvent(o.payload.data).tenantId);
    }
    // the id handed to the caller is the id the event carries (callers store it, e.g. merge lineage)
    for (const [i, id] of Object.entries(ids)) if (committed.has(Number(i))) expect(db.outbox.some((o) => parseAuditEvent(o.payload.data).id === id)).toBe(true);
    expect(new Set(db.outbox.map((o) => o.dedupeKey)).size).toBe(db.outbox.length);
  });

  it('the caller keeps its own id and createdAt in the event; the result is row-shaped', async () => {
    const db = new ProducerDb(); const m = mk();
    const at = new Date('2026-05-06T07:08:09.010Z');
    const row: any = await db.$transaction((tx) => m.create.call({ $parent: tx }, { data: { ...data(1), id: 'fixed-id', createdAt: at } }));
    expect(row.id).toBe('fixed-id'); expect(row.createdAt).toEqual(at);
    const ev = parseAuditEvent(db.outbox[0].payload.data);
    expect(ev.id).toBe('fixed-id'); expect(ev.createdAt).toEqual(at);
  });

  it('select picks columns; include and a duplicate id without skipDuplicates fail loudly', async () => {
    const db = new ProducerDb(); const m = mk();
    const picked: any = await db.$transaction((tx) => m.create.call({ $parent: tx }, { data: { ...data(1), id: 'a1' }, select: { id: true, action: true } }));
    expect(picked).toEqual({ id: 'a1', action: 'x.y' });
    await expect(db.$transaction((tx) => m.create.call({ $parent: tx }, { data: data(2), include: { tenant: true } } as any))).rejects.toThrow(/include is not supported/);
    await expect(db.$transaction((tx) => m.create.call({ $parent: tx }, { data: { ...data(3), id: 'a1' } }))).rejects.toBeInstanceOf(AuditOutboxDuplicateError);
    const r = await db.$transaction((tx) => m.createMany.call({ $parent: tx }, { data: [{ ...data(4), id: 'a1' }, { ...data(5), id: 'a5' }], skipDuplicates: true }));
    expect(r).toEqual({ count: 1 });
    expect(db.outbox.length).toBe(2);
  });
});

describe('T3 no best-effort audit', () => {
  it('a failing outbox insert rejects the caller and no business row commits (50 of 50)', async () => {
    const db = new ProducerDb(); db.failOutboxFor = 't0'; const m = mk();
    let errors = 0;
    for (let i = 0; i < 50; i++) {
      try { await db.$transaction(async (tx) => { tx.invoices.push(`inv${i}`); await m.create.call({ $parent: tx }, { data: { ...data(i), tenantId: 't0' } }); }); }
      catch (e) { expect((e as Error).message).toMatch(/trigger/); errors++; }
    }
    expect(errors).toBe(50); expect(db.invoices.length).toBe(0); expect(db.outbox.length).toBe(0);
  });

  it('the extension source contains no catch, no .catch( and no swallowing helper', () => {
    for (const f of ['with-audit-outbox.ts', 'audit-row.ts']) {
      const src = fs.readFileSync(path.join(__dirname, f), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/.*$/gm, '');
      expect(src).not.toMatch(/\bcatch\b/); expect(src).not.toMatch(/\.finally\(/); expect(src).not.toMatch(/Promise\.allSettled/);
    }
  });

  it('a throwing enqueue seam propagates unchanged (never swallowed)', async () => {
    const m = mk({ enqueue: async () => { throw new Error('boom'); } });
    await expect(m.create.call({ $parent: {} }, { data: data(1) })).rejects.toThrow('boom');
    await expect(m.createMany.call({ $parent: {} }, { data: [data(1)] })).rejects.toThrow('boom');
  });
});
