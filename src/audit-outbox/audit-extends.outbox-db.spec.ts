/**
 * P12-19 PR B: the audit outbox extension on a REAL Prisma `$extends` against a REAL PostgreSQL (no fakes, no injected `parentOf`).
 * Proves what PR A could only assume (W817 UNVERIFIED 1): `Prisma.getExtensionContext(this).$parent` is the caller's interactive-transaction client,
 * so the outbox row commits and rolls back with the business row; the caller's `id` and `createdAt` reach the event unchanged; mode "off" is a no-op.
 * Also the booted Nest DI points of plan section 5.2 that need a real pool (one pool, shutdown closes it) and the drain watermark SQL (T8).
 *
 * Private database per suite on AUDIT_TEST_ADMIN_URL (else OUTBOX_TEST_ADMIN_URL, else the local cluster on 5433); created and dropped here. Never TEST, never LIVE, no real data.
 * Run: npm run test:outbox-db -- audit-extends
 */
import { Client } from 'pg';
import { Test } from '@nestjs/testing';
import { DataClients } from '../prisma/data-split/data-clients';
import { PRISMA_RAW, PrismaModule, resetPrismaModuleConfigurationForTests } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../outbox/outbox-public';
import { AUDIT_RECORDED_EVENT, parseAuditEvent } from './audit-event.contract';
import { auditPendingBefore, drainVerdict } from './audit-drain-watermark';
import { withAuditOutbox } from './with-audit-outbox';

const ADMIN_URL = process.env.AUDIT_TEST_ADMIN_URL ?? process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';
const OPTS = { mode: 'outbox', ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE' } as const;

const DDL = `
CREATE TABLE "OutboxEvent" (
  "id" TEXT NOT NULL, "type" TEXT NOT NULL, "aggregateType" TEXT NOT NULL, "aggregateId" TEXT NOT NULL, "target" TEXT NOT NULL DEFAULT 'INTERNAL',
  "payload" JSONB NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING', "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastError" TEXT, "dedupeKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sentAt" TIMESTAMP(3), CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OutboxEvent_dedupeKey_key" ON "OutboxEvent"("dedupeKey");
-- the LOCAL audit table of the generated test client (actor-shaped). The extension must never write it; mode off must.
CREATE TABLE "AuditLog" ("id" TEXT NOT NULL, "actor" TEXT NOT NULL, "action" TEXT NOT NULL, "resource" TEXT NOT NULL, "resourceId" TEXT, "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id"));
CREATE TABLE w826_biz (id TEXT PRIMARY KEY);
`;

let qPid = 0; let dbName = ''; let url = ''; let admin: Client; let q: Client; const clients: PrismaService[] = [];
const scalar = async (sql: string, args: unknown[] = []): Promise<number> => Number((await q.query(sql, args)).rows[0].n);
const counts = async () => ({ biz: await scalar('SELECT COUNT(*)::int n FROM w826_biz'), outbox: await scalar('SELECT COUNT(*)::int n FROM "OutboxEvent"'), local: await scalar('SELECT COUNT(*)::int n FROM "AuditLog"') });
const reset = async () => { await q.query('TRUNCATE w826_biz, "OutboxEvent", "AuditLog"'); };

function newPrisma(): PrismaService {
  const saved = process.env.DATABASE_URL; process.env.DATABASE_URL = url;
  try { const p = new PrismaService(); clients.push(p); return p; } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
}
const dataFor = (i: number, extra: Record<string, unknown> = {}) => ({ tenantId: `t${i % 5}`, actorId: `u${i}`, action: 'invoice.void', resource: 'Invoice', resourceId: `inv${i}`, patientId: null, metadata: { i }, ...extra });

beforeAll(async () => {
  dbName = `w826_audit_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  admin = new Client({ connectionString: ADMIN_URL }); await admin.connect();
  await admin.query(`CREATE DATABASE "${dbName}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${dbName}`; url = u.toString();
  q = new Client({ connectionString: url }); await q.connect();
  await q.query(DDL);
  qPid = Number((await q.query('SELECT pg_backend_pid() p')).rows[0].p);
});
afterAll(async () => {
  resetPrismaModuleConfigurationForTests(); // leave the process-level configuration as found
  for (const c of clients) await c.$disconnect().catch(() => undefined);
  await q?.end().catch(() => undefined);
  if (admin) { await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined); await admin.end(); }
});
beforeEach(reset);

describe('real $extends, actor profile (W833): the 7-column Marketplace shape', () => {
  const ACTOR = { ...OPTS, profile: 'actor' } as const;
  const adata = (i: number, extra: Record<string, unknown> = {}) => ({ actor: `u${i}`, action: 'growth.erase', resource: 'Subject', resourceId: `s${i}`, metadata: { i }, ...extra });

  it('commit and rollback: same atomicity as the tenant profile; payload carries profile actor; aggregateId is the single-log constant; owner parse accepts it', async () => {
    const ext = withAuditOutbox(newPrisma(), ACTOR);
    const at = new Date('2026-01-02T03:04:05.678Z');
    const out: any = await ext.$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('a1')`); return tx.auditLog.create({ data: adata(1, { id: 'actor-id-1', createdAt: at }) }); });
    expect(await counts()).toEqual({ biz: 1, outbox: 1, local: 0 });
    expect(out).toEqual({ id: 'actor-id-1', actor: 'u1', action: 'growth.erase', resource: 'Subject', resourceId: 's1', metadata: { i: 1 }, createdAt: at });
    const ev = (await q.query('SELECT * FROM "OutboxEvent"')).rows[0];
    expect(ev.aggregateId).toBe('kiorly'); expect(ev.dedupeKey).toBe('audit:actor-id-1'); expect(ev.payload.data.profile).toBe('actor');
    const row = parseAuditEvent(ev.payload.data, 'actor');
    expect(row).toEqual(out);
    expect(() => parseAuditEvent(ev.payload.data)).toThrow(/does not match/);
    await reset();
    await expect(ext.$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('a2')`); await tx.auditLog.create({ data: adata(2) }); throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await counts()).toEqual({ biz: 0, outbox: 0, local: 0 });
  });

  it('500 transactions on 8 workers, every 7th rolled back: events = committed audit rows, orphans 0, local 0', async () => {
    const ext = withAuditOutbox(newPrisma(), ACTOR);
    const N = 500; let expectedBiz = 0; let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++; if (i >= N) return;
        try {
          await ext.$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('p${i}')`); await tx.auditLog.create({ data: adata(i, { id: `p${i}` }) }); if (i % 7 === 0) throw new Error('rollback'); });
          expectedBiz++;
        } catch (e) { if ((e as Error).message !== 'rollback') throw e; }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    expect(await counts()).toEqual({ biz: expectedBiz, outbox: expectedBiz, local: 0 });
    expect(await scalar(`SELECT COUNT(*)::int n FROM "OutboxEvent" e WHERE NOT EXISTS (SELECT 1 FROM w826_biz b WHERE 'audit:' || b.id = e."dedupeKey")`)).toBe(0);
  }, 120000);

  it('a Clinic-shaped write on an actor-profile client is refused (unknown field) and writes nothing', async () => {
    const ext = withAuditOutbox(newPrisma(), ACTOR);
    await expect(ext.$transaction(async (tx: any) => { await tx.auditLog.create({ data: dataFor(1) }); })).rejects.toThrow(/unknown field/);
    expect(await counts()).toEqual({ biz: 0, outbox: 0, local: 0 });
  });
});

describe('real $extends: the outbox row is in the CALLER transaction', () => {
  it('commit: business row, one outbox event, 0 local audit rows; caller id and createdAt reach the event unchanged; parseAuditEvent accepts the stored payload', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    const at = new Date('2026-01-02T03:04:05.678Z');
    const out: any = await ext.$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('b1')`);
      return tx.auditLog.create({ data: dataFor(1, { id: 'caller-id-1', createdAt: at }) });
    });
    expect(await counts()).toEqual({ biz: 1, outbox: 1, local: 0 });
    expect(out.id).toBe('caller-id-1'); expect(out.createdAt.toISOString()).toBe(at.toISOString());
    const ev = (await q.query('SELECT * FROM "OutboxEvent"')).rows[0];
    expect(ev.type).toBe(AUDIT_RECORDED_EVENT); expect(ev.dedupeKey).toBe('audit:caller-id-1'); expect(ev.target).toBe('DB:PLATFORM'); expect(ev.aggregateId).toBe('t1'); expect(ev.status).toBe('PENDING');
    expect(ev.payload.sourceDb).toBe('MARKETPLACE'); expect(ev.payload.targets).toEqual(['PLATFORM']);
    const row = parseAuditEvent(ev.payload.data);
    expect(row.id).toBe('caller-id-1'); expect(row.createdAt.toISOString()).toBe('2026-01-02T03:04:05.678Z'); expect(row.metadata).toEqual({ i: 1 });
  });

  it('rollback: business row and audit write both thrown away: 0 orphan events, 0 business rows, 0 local rows', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    await expect(ext.$transaction(async (tx: any) => {
      await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('b2')`);
      await tx.auditLog.create({ data: dataFor(2, { id: 'rolled-back' }) });
      throw new Error('business failure after the audit write');
    })).rejects.toThrow('business failure after the audit write');
    expect(await counts()).toEqual({ biz: 0, outbox: 0, local: 0 });
  });

  it('createMany in a transaction: 3 events commit together, and a rolled-back createMany leaves 0', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    const made: any = await ext.$transaction(async (tx: any) => tx.auditLog.createMany({ data: [dataFor(1), dataFor(2), dataFor(3)] }));
    expect(made).toEqual({ count: 3 }); expect((await counts()).outbox).toBe(3);
    await reset();
    await expect(ext.$transaction(async (tx: any) => { await tx.auditLog.createMany({ data: [dataFor(4), dataFor(5), dataFor(6)] }); throw new Error('nope'); })).rejects.toThrow('nope');
    expect((await counts()).outbox).toBe(0);
  });

  it('B1: non-transactional createMany is all-or-nothing: an invalid row k or a duplicate id without skipDuplicates commits 0 outbox rows (was: rows 1..k-1 stayed)', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    await expect((ext as any).auditLog.createMany({ data: [dataFor(1, { id: 'cm-ok' }), dataFor(2, { action: '' })] })).rejects.toThrow();
    expect((await counts()).outbox).toBe(0); // validated before any enqueue
    await expect((ext as any).auditLog.createMany({ data: [dataFor(3, { id: 'cm-dup' }), dataFor(4, { id: 'cm-dup' })] })).rejects.toThrow(/already recorded/);
    expect((await counts()).outbox).toBe(0); // the first enqueue rolled back with the failing second one
    const ok: any = await (ext as any).auditLog.createMany({ data: [dataFor(5, { id: 'cm-a' }), dataFor(6, { id: 'cm-b' })] });
    expect(ok).toEqual({ count: 2 }); expect((await counts()).outbox).toBe(2);
    const again: any = await (ext as any).auditLog.createMany({ data: [dataFor(5, { id: 'cm-a' }), dataFor(7, { id: 'cm-c' })], skipDuplicates: true });
    expect(again).toEqual({ count: 1 }); expect((await counts()).outbox).toBe(3);
  });

  it('1000 transactions on 8 workers, every 7th rolled back, every 11th a createMany of 3: events = committed audit rows, orphans 0, local 0', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    const N = 1000; let expectedEvents = 0; let expectedBiz = 0; let next = 0;
    const worker = async () => {
      for (;;) {
        const i = next++; if (i >= N) return;
        const rollback = i % 7 === 0; const many = i % 11 === 0;
        try {
          await ext.$transaction(async (tx: any) => {
            await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('n${i}')`);
            if (many) await tx.auditLog.createMany({ data: [dataFor(i, { id: `m${i}a` }), dataFor(i, { id: `m${i}b` }), dataFor(i, { id: `m${i}c` })] });
            else await tx.auditLog.create({ data: dataFor(i, { id: `c${i}` }) });
            if (rollback) throw new Error('rollback');
          });
          expectedBiz++; expectedEvents += many ? 3 : 1;
        } catch (e) { if ((e as Error).message !== 'rollback') throw e; }
      }
    };
    await Promise.all(Array.from({ length: 8 }, worker));
    expect(await counts()).toEqual({ biz: expectedBiz, outbox: expectedEvents, local: 0 });
    // every event belongs to a committed business row, and every committed business row has its event(s)
    const orphanEvents = await scalar(`SELECT COUNT(*)::int n FROM "OutboxEvent" e WHERE NOT EXISTS (SELECT 1 FROM w826_biz b WHERE b.id = 'n' || regexp_replace(e."dedupeKey", '^audit:[cm]([0-9]+).*$', '\\1'))`);
    const bizWithoutEvent = await scalar(`SELECT COUNT(*)::int n FROM w826_biz b WHERE NOT EXISTS (SELECT 1 FROM "OutboxEvent" e WHERE regexp_replace(e."dedupeKey", '^audit:[cm]([0-9]+).*$', '\\1') = substr(b.id, 2))`);
    expect(orphanEvents).toBe(0); expect(bizWithoutEvent).toBe(0);
  }, 120000);

  it('ids and timestamps: given values are kept; absent ones are minted once and the returned row equals the stored event', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    const out: any = await ext.$transaction(async (tx: any) => tx.auditLog.create({ data: dataFor(9) }));
    const row = parseAuditEvent((await q.query('SELECT payload FROM "OutboxEvent"')).rows[0].payload.data);
    expect(out.id).toBe(row.id); expect(out.createdAt.toISOString()).toBe(row.createdAt.toISOString()); expect(row.id.length).toBeGreaterThan(10);
  });

  it('a failing outbox insert rejects the caller and commits nothing (no best-effort audit)', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    await q.query(`CREATE FUNCTION w826_refuse() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'outbox refused'; END $$ LANGUAGE plpgsql; CREATE TRIGGER w826_t BEFORE INSERT ON "OutboxEvent" FOR EACH ROW EXECUTE FUNCTION w826_refuse();`);
    try {
      await expect(ext.$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('b3')`); await tx.auditLog.create({ data: dataFor(3) }); })).rejects.toThrow(/outbox refused/);
      expect(await counts()).toEqual({ biz: 0, outbox: 0, local: 0 });
    } finally { await q.query('DROP TRIGGER w826_t ON "OutboxEvent"; DROP FUNCTION w826_refuse()'); }
  });

  it('a retried business transaction cannot double-publish the same audit id (dedupe key), and the caller is told', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    await ext.$transaction(async (tx: any) => tx.auditLog.create({ data: dataFor(1, { id: 'same' }) }));
    await expect(ext.$transaction(async (tx: any) => tx.auditLog.create({ data: dataFor(1, { id: 'same' }) }))).rejects.toThrow(/already recorded/);
    expect((await counts()).outbox).toBe(1);
  });

  it('OutboxService.enqueue accepts the extended client as its client (DI point 6: no recursion, outboxEvent is not auditLog)', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS) as unknown as PrismaService;
    const made = await OutboxService.prototype.enqueue.call({} as OutboxService, ext, { type: 'x.y.v1', aggregateType: 'T', aggregateId: 'a', payload: { k: 1 }, dedupeKey: 'k1' });
    expect(made).not.toBeNull(); expect((await counts()).outbox).toBe(1);
  });
});

describe('mode off is a no-op', () => {
  it('returns the same object; auditLog.create writes the LOCAL row and the outbox stays empty', async () => {
    const base = newPrisma();
    expect(withAuditOutbox(base, { mode: 'off' })).toBe(base);
    expect(withAuditOutbox(base, {})).toBe(base); // AUDIT_OUTBOX_MODE unset in this suite
    const same = withAuditOutbox(base, { mode: 'off' });
    await same.$transaction(async (tx: any) => tx.auditLog.create({ data: { id: 'local-1', actor: 'u', action: 'a', resource: 'r' } }));
    expect(await counts()).toEqual({ biz: 0, outbox: 0, local: 1 });
  });
});

describe('drain watermark on real Postgres (T8)', () => {
  it('10 pending events: PENDING_DRAIN; DEAD counts as pending and is reported; after SENT: SEAL; the cut-off and an unreadable payload behave fail-closed', async () => {
    const ext = withAuditOutbox(newPrisma(), OPTS);
    for (let i = 0; i < 10; i++) await ext.$transaction(async (tx: any) => tx.auditLog.create({ data: dataFor(i, { id: `d${i}`, createdAt: new Date(`2026-03-01T0${i}:00:00.000Z`) }) }));
    await ext.$transaction(async (tx: any) => tx.auditLog.create({ data: dataFor(50, { id: 'next-day', createdAt: new Date('2026-03-02T00:00:00.000Z') }) }));
    const end = new Date('2026-03-01T23:59:59.999Z');
    let s = await auditPendingBefore(ext as never, end);
    expect(s).toEqual({ pending: 10, dead: 0, oldest: '2026-03-01T00:00:00.000Z' }); expect(drainVerdict(s)).toBe('PENDING_DRAIN'); // the next-day event is not counted
    await q.query(`UPDATE "OutboxEvent" SET status='DEAD' WHERE "dedupeKey"='audit:d3'`);
    s = await auditPendingBefore(ext as never, end); expect(s.pending).toBe(10); expect(s.dead).toBe(1); expect(drainVerdict(s)).toBe('PENDING_DRAIN');
    await q.query(`INSERT INTO "OutboxEvent" (id,type,"aggregateType","aggregateId",target,payload,status) VALUES ('bad','${AUDIT_RECORDED_EVENT}','AuditLog','t','DB:PLATFORM','{"data":{"row":{"createdAt":"not a date"}}}','PENDING')`);
    expect((await auditPendingBefore(ext as never, end)).pending).toBe(11); // unreadable createdAt cannot be proven to be after the cut-off
    await q.query(`UPDATE "OutboxEvent" SET status='FAILED' WHERE "dedupeKey"='audit:d4'`);
    expect((await auditPendingBefore(ext as never, end)).pending).toBe(11); // FAILED still counts
    await q.query(`UPDATE "OutboxEvent" SET status='SENT' WHERE type='${AUDIT_RECORDED_EVENT}'`);
    s = await auditPendingBefore(ext as never, end); expect(s).toEqual({ pending: 0, dead: 0, oldest: null }); expect(drainVerdict(s)).toBe('SEAL');
    await q.query(`UPDATE "OutboxEvent" SET status='PAUSED_BY_OPERATOR' WHERE "dedupeKey"='audit:d0'`);
    expect((await auditPendingBefore(ext as never, end)).pending).toBe(1); // an unknown status blocks the seal
  });
  it('other event types never count', async () => {
    await q.query(`INSERT INTO "OutboxEvent" (id,type,"aggregateType","aggregateId",payload) VALUES ('o1','xdb.other.v1','X','a','{}')`);
    expect((await auditPendingBefore(newPrisma() as never, new Date('2030-01-01T00:00:00Z'))).pending).toBe(0);
  });
});

describe('booted Nest with the real PrismaService under the PrismaService token (DI points 1, 2, 3, 5)', () => {
  it('extended client under the token; interactive transaction commits and rolls back with the audit event; DataClients holds it; ONE pool; shutdown closes it', async () => {
    // earlier tests of this suite hold their own pools: close them so the connection counts below belong to the Nest-booted client only
    for (const c of clients) await c.$disconnect();
    await new Promise((r) => setTimeout(r, 300));
    expect(await scalar(`SELECT COUNT(*)::int n FROM pg_stat_activity WHERE datname = $1 AND pid <> $2`, [dbName, qPid])).toBe(0);
    const saved = process.env.DATABASE_URL; process.env.DATABASE_URL = url;
    let mod;
    // The suite's earlier tests built standalone PrismaService clients (direct unit-of-work tests), which trips configure's call-order guard. Those clients are not in a Nest container,
    // so clearing the process-level record with the test seam is correct here; the guard itself stays strict for application code (its own unit spec proves it throws).
    resetPrismaModuleConfigurationForTests();
    PrismaModule.configure({ extend: (b) => withAuditOutbox(b, OPTS) });
    try { mod = await Test.createTestingModule({ imports: [PrismaModule] }).compile(); } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
    const raw = mod.get<PrismaService>(PRISMA_RAW); const pub = mod.get(PrismaService);
    const conn = jest.spyOn(raw, '$connect');
    await mod.init();
    expect(conn).toHaveBeenCalledTimes(1); // raw lifecycle runs once; the extended object's forwarded hooks are hidden (measured: without the hiding, $connect ran twice)
    expect(pub).not.toBe(raw); expect(pub).not.toBeInstanceOf(PrismaService); // a different object: why the lifecycle stays on the raw class
    expect(mod.get(DataClients).marketplace).toBe(pub);
    expect(typeof (pub as any).onModuleInit).toBe('undefined'); expect(typeof (pub as any).onModuleDestroy).toBe('undefined'); // hooks live on the raw class only (the real $extends object exposes them; the module hides them)
    const disc = jest.spyOn(raw, '$disconnect');

    await pub.$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('nest1')`); await tx.auditLog.create({ data: dataFor(1, { id: 'nest-1' }) }); });
    await expect(pub.$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`INSERT INTO w826_biz (id) VALUES ('nest2')`); await tx.auditLog.create({ data: dataFor(2, { id: 'nest-2' }) }); throw new Error('x'); })).rejects.toThrow('x');
    expect(await counts()).toEqual({ biz: 1, outbox: 1, local: 0 });
    // DataClients path (CrossDbEvents / consumers use it): same behaviour
    await (mod.get(DataClients).marketplace as any).$transaction(async (tx: any) => tx.auditLog.create({ data: dataFor(3, { id: 'nest-3' }) }));
    expect((await counts()).outbox).toBe(2);

    // one pool: concurrent work through the extended client never opens more connections than the base pool allows (default max 10), and no second pool exists
    await Promise.all(Array.from({ length: 30 }, (_, i) => pub.$transaction(async (tx: any) => tx.auditLog.create({ data: dataFor(i, { id: `p${i}` }) }))));
    const active = await scalar(`SELECT COUNT(*)::int n FROM pg_stat_activity WHERE datname = $1 AND pid <> $2`, [dbName, qPid]);
    expect(active).toBeLessThanOrEqual(10); // the base pool's max (DEFAULT_POOL_MAX), measured without the suite's own probe connection
    await mod.close();
    expect(disc).toHaveBeenCalledTimes(1);
    await new Promise((r) => setTimeout(r, 300));
    expect(await scalar(`SELECT COUNT(*)::int n FROM pg_stat_activity WHERE datname = $1 AND pid <> $2`, [dbName, qPid])).toBe(0); // shutdown closed the base pool: no leaked connection
  }, 120000);
});
