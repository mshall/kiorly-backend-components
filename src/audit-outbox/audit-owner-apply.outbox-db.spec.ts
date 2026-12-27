/**
 * P12-19 condition F1 (W845 review, W853): the audit OWNER apply on a REAL PostgreSQL, both profiles. Until now `registerAuditOwner` / `applyAuditEvent` were proven with fakes only.
 * Here the subscriber registered by `registerAuditOwner` is driven through the REAL `consumeOnce` (transactional inbox) against real tables:
 *  - actor profile (7 columns): the REAL generated Prisma client (its `AuditLog` is the actor-shaped Marketplace model, so `createMany({ skipDuplicates })` is the real ON CONFLICT path).
 *  - tenant profile (11 columns): the generated client has no tenant-shaped model, so a thin pg adapter runs the SAME tx contract (`inboxEvent.createMany/update`, `auditLog.createMany` with
 *    skipDuplicates = INSERT ... ON CONFLICT (id) DO NOTHING) on a real 11-column table. The SQL is real; only the client wrapper is hand written (UNVERIFIED: the Clinic Prisma model itself).
 *    The adapter is NOT a neutral mock for `metadata`: it reproduces the behaviour MEASURED on 26 Dec 2026 with the real generated Clinic client (Prisma 7.10.1, `AuditLog.metadata Json?`, `createMany`, 5 rows per input):
 *    `metadata: null` -> JSON value null (0 of 5 `IS NULL`); `Prisma.DbNull` -> SQL NULL (5 of 5); `Prisma.JsonNull` -> JSON null (0 of 5); key absent -> SQL NULL (5 of 5); a DbNull from another generated client is accepted (SQL NULL).
 *    So here a JS null becomes the JSON value null and only the DbNull sentinel becomes SQL NULL; the tenant `metadata: null` case is red unless `applyAuditEvent` maps null to `Prisma.DbNull` (W856, D1).
 * Per profile: apply an event, replay is a no-op (inbox layer, and primary-key layer after an inbox purge), and `metadata: null` is stored as SQL NULL.
 *
 * Private database per suite on a private container (OWNER_TEST_ADMIN_URL, else AUDIT_TEST_ADMIN_URL, else OUTBOX_TEST_ADMIN_URL, else the local cluster on 5433); created and dropped here.
 * Never TEST, never LIVE, no real data. Run: npm run test:outbox-db -- audit-owner-apply
 */
import { Client, Pool } from 'pg';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';
import { consumeOnce } from '../outbox/outbox-public';
import type { XdbEvent } from '../outbox/outbox-public';
import {
  ActorAuditRow, AuditRow, AUDIT_OWNER_CONSUMER, AUDIT_RECORDED_EVENT, AuditProfileName, toEventData,
} from './audit-event.contract';
import { applyAuditEvent, registerAuditOwner } from './audit-owner-apply';

const ADMIN_URL = process.env.OWNER_TEST_ADMIN_URL ?? process.env.AUDIT_TEST_ADMIN_URL ?? process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';

const INBOX_DDL = `
CREATE TABLE "InboxEvent" (
  "id" TEXT NOT NULL, "consumer" TEXT NOT NULL, "eventId" TEXT NOT NULL, "sourceDb" TEXT NOT NULL, "type" TEXT NOT NULL, "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RECEIVED', "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "processedAt" TIMESTAMP(3),
  CONSTRAINT "InboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InboxEvent_consumer_eventId_key" ON "InboxEvent"("consumer", "eventId");
`;
const ACTOR_DDL = `${INBOX_DDL}
CREATE TABLE "AuditLog" ("id" TEXT NOT NULL, "actor" TEXT NOT NULL, "action" TEXT NOT NULL, "resource" TEXT NOT NULL, "resourceId" TEXT, "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id"));
`;
const TENANT_DDL = `${INBOX_DDL}
CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "actorId" TEXT, "clinicId" TEXT, "action" TEXT NOT NULL, "resource" TEXT NOT NULL, "resourceId" TEXT, "patientId" TEXT, "patientMrn" TEXT,
  "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id")
);
`;

/** The owner-side tx contract (`consumeOnce` + `applyAuditEvent`) on a real pg pool, for the tenant-shaped table the generated client lacks. */
class PgOwnerClient {
  constructor(private readonly pool: Pool) {}
  async $transaction<T>(fn: (tx: any) => Promise<T>): Promise<T> {
    const c = await this.pool.connect();
    const json = (v: unknown) => (v === null || v === undefined || v === Prisma.DbNull ? null : JSON.stringify(v));
    // measured real-client semantics for the Json? `metadata` column: undefined/DbNull -> SQL NULL, a JS null -> the JSON value null
    const meta = (v: unknown) => (v === null ? 'null' : json(v));
    const tx = {
      inboxEvent: {
        createMany: async ({ data }: { data: any[] }) => {
          let count = 0;
          for (const d of data) {
            const r = await c.query(
              `INSERT INTO "InboxEvent" ("id","consumer","eventId","sourceDb","type","payload") VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5::jsonb) ON CONFLICT ("consumer","eventId") DO NOTHING`,
              [d.consumer, d.eventId, d.sourceDb, d.type, json(d.payload)],
            );
            count += r.rowCount ?? 0;
          }
          return { count };
        },
        update: async ({ where, data }: any) => {
          await c.query(`UPDATE "InboxEvent" SET "status"=$3, "processedAt"=$4 WHERE "consumer"=$1 AND "eventId"=$2`, [where.consumer_eventId.consumer, where.consumer_eventId.eventId, data.status, data.processedAt]);
        },
      },
      auditLog: {
        createMany: async ({ data, skipDuplicates }: { data: Record<string, unknown>[]; skipDuplicates?: boolean }) => {
          let count = 0;
          for (const d of data) {
            const cols = Object.keys(d);
            const sql = `INSERT INTO "AuditLog" (${cols.map((k) => `"${k}"`).join(',')}) VALUES (${cols.map((k, i) => (k === 'metadata' ? `$${i + 1}::jsonb` : k === 'createdAt' ? `$${i + 1}::timestamp` : `$${i + 1}`)).join(',')})${skipDuplicates ? ' ON CONFLICT ("id") DO NOTHING' : ''}`;
            const r = await c.query(sql, cols.map((k) => (k === 'metadata' ? meta(d[k]) : k === 'createdAt' ? (d[k] as Date).toISOString() : d[k])));
            count += r.rowCount ?? 0;
          }
          return { count };
        },
      },
    };
    try { await c.query('BEGIN'); const out = await fn(tx); await c.query('COMMIT'); return out; } catch (e) { await c.query('ROLLBACK').catch(() => undefined); throw e; } finally { c.release(); }
  }
}

interface Ctx { name: string; url: string; q: Client; client: any; close: () => Promise<void> }
const made: Ctx[] = []; let admin: Client;

async function makeDb(tag: string, ddl: string, kind: 'prisma' | 'pg'): Promise<Ctx> {
  const name = `w853_${tag}_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await admin.query(`CREATE DATABASE "${name}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${name}`; const url = u.toString();
  const q = new Client({ connectionString: url }); await q.connect(); await q.query(ddl);
  let client: any; let close: () => Promise<void>;
  if (kind === 'prisma') {
    const saved = process.env.DATABASE_URL; process.env.DATABASE_URL = url;
    try { client = new PrismaService(); } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
    close = async () => { await client.$disconnect().catch(() => undefined); };
  } else {
    const pool = new Pool({ connectionString: url, max: 4 }); client = new PgOwnerClient(pool);
    close = async () => { await pool.end().catch(() => undefined); };
  }
  const ctx = { name, url, q, client, close }; made.push(ctx); return ctx;
}

beforeAll(async () => { admin = new Client({ connectionString: ADMIN_URL }); await admin.connect(); });
afterAll(async () => {
  for (const c of made) { await c.close(); await c.q.end().catch(() => undefined); await admin.query(`DROP DATABASE IF EXISTS "${c.name}" WITH (FORCE)`).catch(() => undefined); }
  await admin?.end().catch(() => undefined);
});

const AT = new Date('2026-01-02T03:04:05.678Z');
const tenantRow = (id: string, extra: Partial<AuditRow> = {}): AuditRow => ({
  id, tenantId: 't1', actorId: 'u1', clinicId: 'c1', action: 'invoice.void', resource: 'Invoice', resourceId: 'inv1', patientId: null, patientMrn: null, metadata: { k: 1 }, createdAt: AT, ...extra,
});
const actorRow = (id: string, extra: Partial<ActorAuditRow> = {}): ActorAuditRow => ({
  id, actor: 'u1', action: 'growth.erase', resource: 'Subject', resourceId: 's1', metadata: { k: 1 }, createdAt: AT, ...extra,
});

/** Owner delivery exactly as production wires it: registerAuditOwner subscribes a handler; the dispatcher hands it to consumeOnce on the owner database. */
function ownerFor(client: any, profile: AuditProfileName) {
  let sub: any;
  registerAuditOwner({ subscribe: (s) => { sub = s; } }, { ownerDb: 'PLATFORM', profile });
  expect(sub.type).toBe(AUDIT_RECORDED_EVENT); expect(sub.consumer).toBe(AUDIT_OWNER_CONSUMER); expect(sub.db).toBe('PLATFORM');
  const deliver = (id: string, data: unknown) => consumeOnce(client, { consumer: sub.consumer, eventId: id, sourceDb: 'MARKETPLACE', type: sub.type, data }, sub.handler);
  return { deliver };
}

const PROFILES: { profile: AuditProfileName; cols: number; kind: 'prisma' | 'pg'; ddl: string; mk: (id: string, extra?: any) => any; wire: (row: any) => unknown }[] = [
  { profile: 'tenant', cols: 11, kind: 'pg', ddl: TENANT_DDL, mk: tenantRow, wire: (r) => toEventData(r) },
  { profile: 'actor', cols: 7, kind: 'prisma', ddl: ACTOR_DDL, mk: actorRow, wire: (r) => toEventData(r, 'actor') },
];

describe.each(PROFILES)('owner apply on real Postgres, profile $profile ($cols columns, $kind client)', ({ profile, cols, kind, ddl, mk, wire }) => {
  let ctx: Ctx; let owner: ReturnType<typeof ownerFor>;
  const n = async (table: string) => Number((await ctx.q.query(`SELECT COUNT(*)::int n FROM "${table}"`)).rows[0].n);
  beforeAll(async () => { ctx = await makeDb(profile, ddl, kind); owner = ownerFor(ctx.client, profile); });
  beforeEach(async () => { await ctx.q.query('TRUNCATE "AuditLog", "InboxEvent"'); });

  it(`apply: one event writes exactly one ${cols}-column row with the producer's id and createdAt; the inbox row is PROCESSED`, async () => {
    expect((await ctx.q.query(`SELECT COUNT(*)::int n FROM information_schema.columns WHERE table_name='AuditLog' AND table_schema='public'`)).rows[0].n).toBe(cols);
    const row = mk('apply-1');
    expect(await owner.deliver('ev-1', wire(row))).toBe('APPLIED');
    expect(await n('AuditLog')).toBe(1);
    // createdAt is TIMESTAMP(3) without zone holding UTC: read it back as UTC (the pg driver would parse it as local time)
    const { createdAtUtc, ...rest } = (await ctx.q.query(`SELECT *, "createdAt" AT TIME ZONE 'UTC' AS "createdAtUtc" FROM "AuditLog"`)).rows[0];
    const stored = { ...rest, createdAt: createdAtUtc };
    expect(stored).toEqual(row); // every column, id and createdAt unchanged, nothing minted by the owner
    expect(stored.createdAt.toISOString()).toBe('2026-01-02T03:04:05.678Z');
    const inbox = (await ctx.q.query('SELECT * FROM "InboxEvent"')).rows;
    expect(inbox).toHaveLength(1); expect(inbox[0]).toMatchObject({ consumer: AUDIT_OWNER_CONSUMER, eventId: 'ev-1', sourceDb: 'MARKETPLACE', status: 'PROCESSED' });
    expect(inbox[0].processedAt).toBeInstanceOf(Date);
  });

  it('replay is a no-op: redelivery is DUPLICATE; after an inbox purge the id primary key (ON CONFLICT DO NOTHING) still holds; a changed payload under the same id never overwrites', async () => {
    const row = mk('replay-1');
    expect(await owner.deliver('ev-r', wire(row))).toBe('APPLIED');
    expect(await owner.deliver('ev-r', wire(row))).toBe('DUPLICATE'); // layer 1: inbox unique (consumer, eventId)
    expect(await n('AuditLog')).toBe(1);
    await ctx.q.query('TRUNCATE "InboxEvent"'); // purged inbox
    expect(await owner.deliver('ev-r2', wire(row))).toBe('APPLIED'); // new event id, same audit id
    expect(await n('AuditLog')).toBe(1); // layer 2: audit id primary key
    const tampered = mk('replay-1', { action: 'tampered' });
    await ctx.q.query('TRUNCATE "InboxEvent"');
    expect(await owner.deliver('ev-r3', wire(tampered))).toBe('APPLIED');
    expect(await n('AuditLog')).toBe(1);
    expect((await ctx.q.query('SELECT action FROM "AuditLog"')).rows[0].action).toBe(row.action); // first write wins
    // the handler on its own reports inserted 0 on a conflict (no inbox involved)
    const out = await (ctx.client as any).$transaction((tx: any) => applyAuditEvent(tx, { eventId: 'x', type: AUDIT_RECORDED_EVENT, sourceDb: 'MARKETPLACE', data: wire(row) } as XdbEvent, profile));
    expect(out).toEqual({ inserted: 0 }); expect(await n('AuditLog')).toBe(1);
    const fresh = await (ctx.client as any).$transaction((tx: any) => applyAuditEvent(tx, { eventId: 'y', type: AUDIT_RECORDED_EVENT, sourceDb: 'MARKETPLACE', data: wire(mk('replay-2')) } as XdbEvent, profile));
    expect(fresh).toEqual({ inserted: 1 }); expect(await n('AuditLog')).toBe(2);
  });

  it('metadata null: applied, stored as SQL NULL (not the JSON value null), and replay of it is still a no-op', async () => {
    const row = mk('meta-null', { metadata: null });
    expect(await owner.deliver('ev-m', wire(row))).toBe('APPLIED');
    const r = (await ctx.q.query(`SELECT metadata, metadata IS NULL AS is_sql_null, jsonb_typeof(metadata) AS t FROM "AuditLog" WHERE id='meta-null'`)).rows[0];
    expect(r.metadata).toBeNull(); expect(r.is_sql_null).toBe(true); expect(r.t).toBeNull();
    expect(await owner.deliver('ev-m', wire(row))).toBe('DUPLICATE');
    await ctx.q.query('TRUNCATE "InboxEvent"');
    await owner.deliver('ev-m2', wire(row));
    expect(await n('AuditLog')).toBe(1);
  });

  it('a poison event (other profile, or a bad column) rolls back the whole owner transaction: no audit row, no inbox row', async () => {
    const other: AuditProfileName = profile === 'tenant' ? 'actor' : 'tenant';
    const foreign = other === 'actor' ? toEventData(actorRow('poison-1'), 'actor') : toEventData(tenantRow('poison-1'));
    await expect(owner.deliver('ev-p', foreign)).rejects.toThrow(/does not match the owner profile/);
    const bad = wire(mk('poison-2')) as any; bad.row.surprise = 1;
    await expect(owner.deliver('ev-p2', bad)).rejects.toThrow(/unknown column surprise/);
    expect(await n('AuditLog')).toBe(0); expect(await n('InboxEvent')).toBe(0);
  });
});
