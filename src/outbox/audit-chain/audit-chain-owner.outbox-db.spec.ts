/**
 * P12-30-A owner chain on a REAL PostgreSQL (private database per suite, created and dropped here; never TEST, never LIVE; no real data).
 * Acceptance A4 (atomic pair, fault injection, concurrent seals), A5 (drain gate and margin), A6 (actor-profile hash parity vs a direct-insert
 * oracle, both chains), A8 (owner read op latest scoped to kiorly: the F-1 fixture kiorly seq 4 / comms seq 9) and A10 (no dropped seal) of
 * `_docs/separation/AH_C2_P12_30_AUDIT_CHAIN_CHECKPOINT_DESIGN_2026-12-27.md` in Clinic.
 * Run: npm run test:outbox-db -- audit-chain-owner
 */
import { Client, types as pgTypes } from 'pg';
import { auditChain } from '@kiorly/engines';
import { PrismaService } from '../../prisma/prisma.service';
import { auditDrainProducer, auditDrainState } from './audit-chain-drain';
import { AuditChainOwner } from './audit-chain-owner';
import { AuditChainStore, type AuditChainDb } from './audit-chain-store';
import { AuditOwnerUnavailableError, type AuditDrainProducer } from './audit-chain-public';
import { auditPendingBefore } from '../../audit-outbox/audit-outbox-public';

const ADMIN_URL = process.env.AUDIT_TEST_ADMIN_URL ?? process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';

const DDL = `
CREATE TABLE "AuditLog" ("id" TEXT NOT NULL, "actor" TEXT NOT NULL, "action" TEXT NOT NULL, "resource" TEXT NOT NULL, "resourceId" TEXT, "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id"));
CREATE TABLE "AuditChainCheckpoint" ("id" TEXT NOT NULL, "orgId" TEXT NOT NULL, "seq" INTEGER NOT NULL, "upToAt" TIMESTAMP(3) NOT NULL, "upToId" TEXT NOT NULL, "rowCount" INTEGER NOT NULL, "chainHash" TEXT NOT NULL, "prevChainHash" TEXT NOT NULL, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AuditChainCheckpoint_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "AuditChainCheckpoint_orgId_seq_key" ON "AuditChainCheckpoint"("orgId", "seq");
CREATE TABLE "OutboxEvent" ("id" TEXT NOT NULL, "type" TEXT NOT NULL, "aggregateType" TEXT NOT NULL, "aggregateId" TEXT NOT NULL, "target" TEXT NOT NULL DEFAULT 'INTERNAL', "payload" JSONB NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING', "attempts" INTEGER NOT NULL DEFAULT 0, "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastError" TEXT, "dedupeKey" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sentAt" TIMESTAMP(3), CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "OutboxEvent_dedupeKey_key" ON "OutboxEvent"("dedupeKey");
`;

const iso = (d: Date): string => d.toISOString();
const at = (base: Date, deltaMs: number): Date => new Date(base.getTime() + deltaMs);

let admin: Client;
let dbName: string;
let url: string;
let q: Client;
let prisma: PrismaService;
let prisma2: PrismaService;
let seqId = 0;
const nextId = (p: string): string => `${p}_${String(++seqId).padStart(4, '0')}`;

async function newPrisma(): Promise<PrismaService> {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  try { const p = new PrismaService(); await p.$connect(); return p; } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
}

beforeAll(async () => {
  // The AuditLog.createdAt / AuditChainCheckpoint.upToAt columns are TIMESTAMP(3) WITHOUT time zone holding UTC (Prisma's convention): parse them as UTC in this test.
  pgTypes.setTypeParser(1114, (v: string) => new Date(v.replace(' ', 'T') + 'Z'));
  admin = new Client({ connectionString: ADMIN_URL }); await admin.connect();
  dbName = `p1230_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await admin.query(`CREATE DATABASE "${dbName}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${dbName}`; url = u.toString();
  q = new Client({ connectionString: url }); await q.connect(); await q.query(DDL);
  prisma = await newPrisma();
  prisma2 = await newPrisma();
});

afterAll(async () => {
  await prisma?.$disconnect().catch(() => undefined);
  await prisma2?.$disconnect().catch(() => undefined);
  await q?.end().catch(() => undefined);
  if (dbName) await admin?.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
  await admin?.end().catch(() => undefined);
});

beforeEach(async () => { await q.query(`TRUNCATE "AuditLog", "AuditChainCheckpoint", "OutboxEvent"`); });

/** One AuditLog row with an explicit createdAt (back-dated relative to T), actor profile, metadata NULL (SQL NULL) or an object. */
async function addAuditRow(o: { at: Date; action?: string; actor?: string; metadata?: unknown; id?: string; resource?: string; resourceId?: string | null }): Promise<string> {
  const id = o.id ?? nextId('aud');
  await q.query(`INSERT INTO "AuditLog" ("id","actor","action","resource","resourceId","metadata","createdAt") VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7)`,
    [id, o.actor ?? 'u1', o.action ?? 'invoice.void', o.resource ?? 'Invoice', o.resourceId ?? null, o.metadata === undefined ? null : JSON.stringify(o.metadata), iso(o.at)]);
  return id;
}

/** One AuditLog outbox row (xdb.audit.recorded.v1). `createdAt` is the producer row's wire createdAt; null/invalid makes the drain state's oldest unusable. */
async function addOutbox(o: { status?: string; createdAt?: string | null; id?: string; type?: string }): Promise<string> {
  const id = o.id ?? nextId('out');
  const createdAt = o.createdAt === undefined ? new Date().toISOString() : o.createdAt;
  const payload = createdAt === null ? { sourceDb: 'MARKETPLACE', targets: ['PLATFORM'], data: { v: 1, row: { id: `r_${id}` } } } : { sourceDb: 'MARKETPLACE', targets: ['PLATFORM'], data: { v: 1, row: { id: `r_${id}`, createdAt } } };
  await q.query(`INSERT INTO "OutboxEvent" ("id","type","aggregateType","aggregateId","payload","status","createdAt") VALUES ($1,$2,'AuditLog','kiorly',$3::jsonb,$4,now())`,
    [id, o.type ?? 'xdb.audit.recorded.v1', JSON.stringify(payload), o.status ?? 'PENDING']);
  return id;
}

function owner(producers: readonly AuditDrainProducer[], opts: { drainTimeoutMs?: number } = {}): AuditChainOwner {
  return new AuditChainOwner(prisma as unknown as AuditChainDb, producers, opts);
}
function dbProducer(name = 'marketplace-producer'): AuditDrainProducer { return auditDrainProducer(name, prisma as never); }

async function checkpoints(orgId?: string): Promise<any[]> {
  const r = orgId ? await q.query(`SELECT * FROM "AuditChainCheckpoint" WHERE "orgId"=$1 ORDER BY "seq"`, [orgId]) : await q.query(`SELECT * FROM "AuditChainCheckpoint" ORDER BY "orgId","seq"`);
  return r.rows;
}
async function auditRows(): Promise<any[]> {
  return (await q.query(`SELECT id, actor, action, resource, "resourceId", metadata, "createdAt" FROM "AuditLog" ORDER BY "createdAt", id`)).rows;
}
async function auditCount(): Promise<number> { return Number((await q.query(`SELECT COUNT(*)::int AS n FROM "AuditLog"`)).rows[0].n); }
async function outboxCount(): Promise<number> { return Number((await q.query(`SELECT COUNT(*)::int AS n FROM "OutboxEvent"`)).rows[0].n); }

/** DB client wrapper that lets one statement inside the owner transaction fail (fault injection for A4/A10). */
function faultyDb(inner: PrismaService, fail: null | 'checkpoint' | 'sealRow'): AuditChainDb {
  return {
    auditLog: inner.auditLog as any,
    auditChainCheckpoint: inner.auditChainCheckpoint as any,
    $transaction: async (fn: any) => inner.$transaction(async (tx: any) => fn({
      auditLog: {
        findMany: (a: any) => tx.auditLog.findMany(a),
        count: (a: any) => tx.auditLog.count(a),
        create: (a: any) => (fail === 'sealRow' ? Promise.reject(new Error('injected seal row failure')) : tx.auditLog.create(a)),
      },
      auditChainCheckpoint: {
        findMany: (a: any) => tx.auditChainCheckpoint.findMany(a),
        findFirst: (a: any) => tx.auditChainCheckpoint.findFirst(a),
        createMany: (a: any) => (fail === 'checkpoint' ? Promise.reject(new Error('injected checkpoint failure')) : tx.auditChainCheckpoint.createMany(a)),
      },
      $queryRawUnsafe: (query: string, ...values: unknown[]) => tx.$queryRawUnsafe(query, ...values),
    })),
  };
}

describe('P12-30-A owner chain, real PostgreSQL', () => {
  it('A4: one owner transaction seals kiorly: checkpoint + audit.seal row commit together; verify is ok and detects tampering', async () => {
    const T = new Date();
    const r1 = await addAuditRow({ at: at(T, -120_000), action: 'invoice.void' });
    const r2 = await addAuditRow({ at: at(T, -110_000), action: 'invoice.paid', metadata: { amount: 10 } });
    const r3 = await addAuditRow({ at: at(T, -100_000), action: 'growth.erase', resourceId: 's1' });
    const s = await owner([dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(s).toMatchObject({ sealed: true, seq: 1, rows: 3, chain: 'kiorly' });
    if (!s.sealed) throw new Error('expected sealed');
    expect(s.upTo.toISOString()).toBe(iso(at(T, -100_000)));

    const cps = await checkpoints('kiorly');
    expect(cps).toHaveLength(1);
    expect(cps[0]).toMatchObject({ orgId: 'kiorly', seq: 1, upToId: r3, rowCount: 3, prevChainHash: auditChain.GENESIS });
    expect(new Date(cps[0].upToAt).toISOString()).toBe(iso(at(T, -100_000)));

    const rows = await auditRows();
    const sealRows = rows.filter((r) => r.action === 'audit.seal');
    expect(sealRows).toHaveLength(1);
    expect(sealRows[0]).toMatchObject({ actor: 'sa1', action: 'audit.seal', resource: 'AuditChainCheckpoint', resourceId: '1', metadata: { rows: 3, upTo: iso(at(T, -100_000)) } });
    expect(rows.filter((r) => r.id === r1 || r.id === r2 || r.id === r3)).toHaveLength(3);

    const v = await owner([dbProducer()]).verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(v).toMatchObject({ ok: true, chain: 'kiorly', checkpoints: 1, sealedRows: 3, unsealedRows: 1, failures: [], pendingDrain: null, pendingDrainState: null });
    expect((v.failures as unknown[]).length).toBe(0);

    // a back-dated edit inside the sealed range still fails verify (tampering answer stays in failures)
    await q.query(`UPDATE "AuditLog" SET "metadata"='{"tampered":true}'::jsonb WHERE id=$1`, [r2]);
    const bad = await owner([dbProducer()]).verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(bad.ok).toBe(false);
    expect(bad.failures).toEqual([expect.objectContaining({ seq: 1 })]);
  });

  it('A4: comms covers only comms.* rows; kiorly covers every row; both chains have independent sequences in one table', async () => {
    const T = new Date();
    const c1 = await addAuditRow({ at: at(T, -130_000), action: 'comms.request' });
    const other = await addAuditRow({ at: at(T, -125_000), action: 'invoice.void' });
    const c2 = await addAuditRow({ at: at(T, -120_000), action: 'comms.final' });
    const sc = await owner([dbProducer()]).seal({ chain: 'comms', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(sc).toMatchObject({ sealed: true, seq: 1, rows: 2, chain: 'comms' });
    expect((await checkpoints('comms'))[0]).toMatchObject({ orgId: 'comms', seq: 1, rowCount: 2, upToId: c2 });
    expect(await checkpoints('kiorly')).toHaveLength(0);
    const sealRow = (await auditRows()).find((r) => r.action === 'comms.audit_seal');
    expect(sealRow).toMatchObject({ resource: 'AuditChainCheckpoint', resourceId: 'comms:1', metadata: { rows: 2, upTo: iso(at(T, -120_000)) } });

    const sk = await owner([dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(sk).toMatchObject({ sealed: true, seq: 1, rows: 3, chain: 'kiorly' }); // c1, other, c2 (the comms.audit_seal row is newer than the cutoff)
    expect((await auditRows()).find((r) => r.action === 'audit.seal')).toMatchObject({ resourceId: '1' });
    const cps = await checkpoints();
    expect(cps.map((c) => `${c.orgId}:${c.seq}`)).toEqual(['comms:1', 'kiorly:1']);
    const vk = await owner([dbProducer()]).verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(vk).toMatchObject({ ok: true, checkpoints: 1, sealedRows: 3, failures: [], pendingDrain: null });
    expect(vk.unsealedRows).toBe(2); // audit.seal + comms.audit_seal rows are newer than the cutoff
    const vc = await owner([dbProducer()]).verify({ chain: 'comms', marginMs: 60_000, now: () => T });
    expect(vc).toMatchObject({ ok: true, checkpoints: 1, sealedRows: 2, failures: [], pendingDrain: null });
    expect(vc.unsealedRows).toBe(1); // only the comms.audit_seal row
    expect(c1 && other).toBeTruthy();
  });

  it('A4/A10: seal audit row failure rolls the checkpoint back (no checkpoint, no seal row); checkpoint failure rolls the seal row back; a later retry seals', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -120_000) });
    await addAuditRow({ at: at(T, -110_000) });
    const before = await auditCount();

    const db1 = faultyDb(prisma, 'sealRow');
    await expect(new AuditChainOwner(db1, [dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T })).rejects.toThrow('injected seal row failure');
    expect(await checkpoints()).toHaveLength(0);
    expect(await auditCount()).toBe(before);

    const db2 = faultyDb(prisma, 'checkpoint');
    await expect(new AuditChainOwner(db2, [dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T })).rejects.toThrow('injected checkpoint failure');
    expect(await checkpoints()).toHaveLength(0);
    expect(await auditCount()).toBe(before);
    expect((await auditRows()).filter((r) => r.action === 'audit.seal')).toHaveLength(0);

    // A10: the failure surfaced (rejected), nothing was deleted, and the retry seals the same rows
    const ok = await owner([dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(ok).toMatchObject({ sealed: true, seq: 1, rows: 2 });
    expect(await checkpoints()).toHaveLength(1);
    expect(await auditCount()).toBe(before + 1);
  });

  it('A4: checkpoint insert is ON CONFLICT DO NOTHING: a (orgId, seq) clash returns CONFLICT without poisoning the transaction (later inserts in the same tx still commit)', async () => {
    const cp = { seq: 1, upToAt: new Date(), upToId: 'x', rowCount: 1, chainHash: 'h1', prevChainHash: auditChain.GENESIS };
    const out = await prisma.$transaction(async (tx) => {
      const store = new AuditChainStore(tx as never, 'kiorly');
      const first = await store.insertCheckpoint('kiorly', cp);
      const clash = await store.insertCheckpoint('kiorly', cp); // same (orgId, seq): INSERT ... ON CONFLICT DO NOTHING -> rowcount 0, no exception
      const next = await store.insertCheckpoint('kiorly', { ...cp, seq: 2, chainHash: 'h2', prevChainHash: 'h1' }); // the transaction is still usable
      return [first, clash, next];
    });
    expect(out).toEqual(['CREATED', 'CONFLICT', 'CREATED']);
    expect((await checkpoints('kiorly')).map((c) => c.seq)).toEqual([1, 2]);
  });

  it('A4: concurrent seals on one chain (two owners) take the advisory lock: one checkpoint, no gap, verify ok', async () => {
    const T = new Date();
    for (let i = 0; i < 5; i++) await addAuditRow({ at: at(T, -120_000 + i * 1000), action: `invoice.${i}` });
    const a = new AuditChainOwner(prisma as unknown as AuditChainDb, [auditDrainProducer('p-a', prisma as never)]);
    const b = new AuditChainOwner(prisma2 as unknown as AuditChainDb, [auditDrainProducer('p-b', prisma2 as never)]);
    const [ra, rb] = await Promise.all([
      a.seal({ chain: 'kiorly', actor: 'sa-a', marginMs: 60_000, now: () => T }),
      b.seal({ chain: 'kiorly', actor: 'sa-b', marginMs: 60_000, now: () => T }),
    ]);
    const sealed = [ra, rb].filter((r) => r.sealed);
    const unsealed = [ra, rb].filter((r) => !r.sealed);
    expect(sealed).toHaveLength(1);
    expect(sealed[0]).toMatchObject({ sealed: true, seq: 1, rows: 5 });
    expect(unsealed).toHaveLength(1);
    expect(unsealed[0]).toMatchObject({ sealed: false, reason: 'NOTHING_TO_SEAL', seq: 1 });
    expect(await checkpoints('kiorly')).toHaveLength(1);
    expect((await auditRows()).filter((r) => r.action === 'audit.seal')).toHaveLength(1);
    const v = await a.verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(v).toMatchObject({ ok: true, checkpoints: 1, sealedRows: 5, failures: [], pendingDrain: null });
  });

  it('A4: a kiorly seal and a comms seal run concurrently and both succeed (independent chains, one table)', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -130_000), action: 'comms.request' });
    await addAuditRow({ at: at(T, -125_000), action: 'invoice.void' });
    await addAuditRow({ at: at(T, -120_000), action: 'comms.final' });
    const o = owner([dbProducer()]);
    const [k, c] = await Promise.all([
      o.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T }),
      o.seal({ chain: 'comms', actor: 'sa1', marginMs: 60_000, now: () => T }),
    ]);
    expect(k).toMatchObject({ sealed: true, seq: 1, rows: 3, chain: 'kiorly' });
    expect(c).toMatchObject({ sealed: true, seq: 1, rows: 2, chain: 'comms' });
    expect((await checkpoints('kiorly'))[0]).toMatchObject({ rowCount: 3 });
    expect((await checkpoints('comms'))[0]).toMatchObject({ rowCount: 2 });
    const sealActions = (await auditRows()).filter((r) => r.action === 'audit.seal' || r.action === 'comms.audit_seal').map((r) => r.action).sort();
    expect(sealActions).toEqual(['audit.seal', 'comms.audit_seal']);
    expect((await o.verify({ chain: 'kiorly', marginMs: 60_000, now: () => T })).ok).toBe(true);
    expect((await o.verify({ chain: 'comms', marginMs: 60_000, now: () => T })).ok).toBe(true);
  });

  it('A5: auditDrainState is unbounded (future pending rows included) and reports oldest null when any pending createdAt is unreadable', async () => {
    const T = new Date('2026-03-01T12:00:00.000Z');
    await addOutbox({ status: 'PENDING', createdAt: '2026-03-01T05:00:00.000Z' });
    await addOutbox({ status: 'DEAD', createdAt: '2026-03-02T01:00:00.000Z' }); // AFTER the day cut-off of auditPendingBefore, before any unbounded bound
    await addOutbox({ status: 'SENT', createdAt: '2026-03-01T01:00:00.000Z' });
    const bad = await addOutbox({ status: 'PENDING', createdAt: 'not-a-date' });
    const unbounded = await auditDrainState(prisma as never);
    expect(unbounded).toEqual({ pending: 3, dead: 1, oldest: null }); // an unreadable pending row makes oldest unusable (refuse to guess)
    const day = await auditPendingBefore(prisma as never, new Date('2026-03-01T23:59:59.999Z'));
    expect(day).toEqual({ pending: 2, dead: 0, oldest: '2026-03-01T05:00:00.000Z' }); // the 03-02 DEAD row is beyond the end-of-day bound, so it is not counted by the bounded sibling
    await q.query(`DELETE FROM "OutboxEvent" WHERE id=$1`, [bad]);
    expect(await auditDrainState(prisma as never)).toEqual({ pending: 2, dead: 1, oldest: '2026-03-01T05:00:00.000Z' });
  });

  it('A5: pending events clamp the cutoff strictly below the oldest (10 pending), only rows before it are sealed; verify reports unsealedRows + pendingDrain, failures []', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -120_000), id: 'row_120' });
    await addAuditRow({ at: at(T, -100_000), id: 'row_100' });
    await addAuditRow({ at: at(T, -90_000), id: 'row_90' });
    for (let i = 0; i < 10; i++) await addOutbox({ status: 'PENDING', createdAt: iso(at(T, -95_000)), id: `p_${i}` });
    const s = await owner([dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(s).toMatchObject({ sealed: true, seq: 1, rows: 2 });
    if (!s.sealed) throw new Error('expected sealed');
    expect(s.upTo.toISOString()).toBe(iso(at(T, -100_000)));
    const cps = await checkpoints('kiorly');
    expect(cps).toHaveLength(1);
    expect(cps[0].upToId).toBe('row_100');
    expect(cps[0].rowCount).toBe(2);
    const v = await owner([dbProducer()]).verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(v).toMatchObject({ ok: true, checkpoints: 1, sealedRows: 2, unsealedRows: 2, failures: [], pendingDrainState: 'PENDING_DRAIN' });
    expect(v.pendingDrain).toEqual({ pending: 10, dead: 0, oldest: iso(at(T, -95_000)) });
    expect(v.failures).toEqual([]);
  });

  it('A5: a DEAD event is pending and clamps the cutoff the same way (reported in dead)', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -120_000), id: 'd_120' });
    await addAuditRow({ at: at(T, -100_000), id: 'd_100' });
    await addAuditRow({ at: at(T, -90_000), id: 'd_90' });
    await addOutbox({ status: 'DEAD', createdAt: iso(at(T, -95_000)) });
    const s = await owner([dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(s).toMatchObject({ sealed: true, seq: 1, rows: 2 });
    const v = await owner([dbProducer()]).verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(v.pendingDrain).toEqual({ pending: 1, dead: 1, oldest: iso(at(T, -95_000)) });
    expect(v).toMatchObject({ ok: true, failures: [], sealedRows: 2 });
  });

  it('A5: a pending event in the SAME millisecond as the last candidate row holds that row (cutoff is strictly before it)', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -120_000), id: 'same_120' });
    await addAuditRow({ at: at(T, -100_000), id: 'same_100' });
    await addOutbox({ status: 'PENDING', createdAt: iso(at(T, -100_000)) });
    const s = await owner([dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(s).toMatchObject({ sealed: true, seq: 1, rows: 1 });
    if (!s.sealed) throw new Error('expected sealed');
    expect(s.upTo.toISOString()).toBe(iso(at(T, -120_000)));
    expect((await checkpoints('kiorly'))[0].upToId).toBe('same_120');
  });

  it('A5: pending older than every row -> NOTHING_TO_SEAL, no checkpoint, no seal row', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -120_000) });
    await addOutbox({ status: 'PENDING', createdAt: iso(at(T, -130_000)) });
    const before = await auditCount();
    const s = await owner([dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(s).toEqual({ sealed: false, reason: 'NOTHING_TO_SEAL', seq: 0, chain: 'kiorly' });
    expect(await checkpoints()).toHaveLength(0);
    expect(await auditCount()).toBe(before);
    const v = await owner([dbProducer()]).verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(v).toMatchObject({ ok: true, checkpoints: 0, sealedRows: 0, unsealedRows: 1, failures: [], pendingDrainState: 'PENDING_DRAIN' });
    expect(v.pendingDrain).toEqual({ pending: 1, dead: 0, oldest: iso(at(T, -130_000)) });
  });

  it('A5: pending with an unparseable createdAt -> PENDING_DRAIN, no checkpoint, nothing written', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -120_000) });
    await addOutbox({ status: 'PENDING', createdAt: 'garbage' });
    const before = await auditCount();
    const s = await owner([dbProducer()]).seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(s).toEqual({ sealed: false, reason: 'PENDING_DRAIN', seq: 0, chain: 'kiorly', pendingDrain: { pending: 1, dead: 0, oldest: null } });
    expect(await checkpoints()).toHaveLength(0);
    expect(await auditCount()).toBe(before);
    const v = await owner([dbProducer()]).verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(v).toMatchObject({ ok: true, failures: [], pendingDrainState: 'PENDING_DRAIN', pendingDrain: { pending: 1, dead: 0, oldest: null } });
  });

  it('A5: drain query error, timeout, malformed answer or no registered producer -> DRAIN_UNAVAILABLE, no checkpoint, no seal row', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -120_000) });
    const before = await auditCount();
    const broken = new AuditChainOwner(prisma as unknown as AuditChainDb, [{ name: 'broken-db', state: async () => { throw new Error('producer down'); } }]);
    expect(await broken.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T })).toEqual({ sealed: false, reason: 'DRAIN_UNAVAILABLE', seq: 0, chain: 'kiorly', unavailableProducers: ['broken-db'] });

    const slow = new AuditChainOwner(prisma as unknown as AuditChainDb, [{ name: 'slow-db', state: () => new Promise(() => undefined) }], { drainTimeoutMs: 30 });
    expect(await slow.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T })).toEqual({ sealed: false, reason: 'DRAIN_UNAVAILABLE', seq: 0, chain: 'kiorly', unavailableProducers: ['slow-db'] });

    const malformed = new AuditChainOwner(prisma as unknown as AuditChainDb, [{ name: 'weird-db', state: async () => ({ pending: -1, dead: 0, oldest: null }) as never }]);
    expect(await malformed.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T })).toEqual({ sealed: false, reason: 'DRAIN_UNAVAILABLE', seq: 0, chain: 'kiorly', unavailableProducers: ['weird-db'] });

    const none = new AuditChainOwner(prisma as unknown as AuditChainDb, []);
    expect(await none.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T })).toEqual({ sealed: false, reason: 'DRAIN_UNAVAILABLE', seq: 0, chain: 'kiorly', unavailableProducers: ['<no audit producer registered>'] });

    expect(await checkpoints()).toHaveLength(0);
    expect(await auditCount()).toBe(before);
    const v = await none.verify({ chain: 'kiorly', marginMs: 60_000, now: () => T });
    expect(v).toMatchObject({ ok: true, checkpoints: 0, failures: [], pendingDrain: null, pendingDrainState: 'DRAIN_UNAVAILABLE' });
    expect(v.pendingDrain).toBeNull();
  });

  it('A5: after delivery (outbox drained) the seal advances; the second seal includes the first seal row; verify has 0 failures and pendingDrain null', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -120_000), id: 'adv_120' });
    await addAuditRow({ at: at(T, -100_000), id: 'adv_100' });
    await addAuditRow({ at: at(T, -90_000), id: 'adv_90' });
    for (let i = 0; i < 10; i++) await addOutbox({ status: 'PENDING', createdAt: iso(at(T, -95_000)), id: `a_${i}` });
    const o = owner([dbProducer()]);
    const s1 = await o.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => T });
    expect(s1).toMatchObject({ sealed: true, seq: 1, rows: 2 });
    await q.query(`UPDATE "OutboxEvent" SET status='SENT', "sentAt"=now()`);
    const F = new Date(T.getTime() + 120_000);
    const s2 = await o.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 60_000, now: () => F }); // cutoff = T + 60s: row_90 and the first seal row are now eligible
    expect(s2).toMatchObject({ sealed: true, seq: 2, rows: 2, chain: 'kiorly' });
    if (!s2.sealed) throw new Error('expected sealed');
    const cps = await checkpoints('kiorly');
    expect(cps.map((c) => c.seq)).toEqual([1, 2]);
    expect(cps[1].prevChainHash).toBe(cps[0].chainHash);
    // The second seal row was created at the database now (well inside the future F): the tail is within the margin for a verify at the real clock.
    const v = await o.verify({ chain: 'kiorly', marginMs: 60_000 });
    expect(v).toMatchObject({ ok: true, checkpoints: 2, sealedRows: 4, unsealedRows: 1, failures: [], pendingDrain: null, pendingDrainState: null });
    expect(v.lastSealedAt).toBeInstanceOf(Date);
  });

  it('A6: both chains equal a direct-insert @kiorly/engines oracle over the owner actor rows (incl. SQL NULL vs object metadata); comms excludes non-comms rows', async () => {
    const T = new Date();
    await addAuditRow({ at: at(T, -150_000), id: 'o1', action: 'invoice.void', metadata: undefined }); // metadata SQL NULL
    await addAuditRow({ at: at(T, -140_000), id: 'o2', action: 'comms.request', metadata: { a: 1, nested: { b: [1, 2] } } });
    await addAuditRow({ at: at(T, -130_000), id: 'o3', action: 'comms.final', metadata: undefined });
    await addAuditRow({ at: at(T, -120_000), id: 'o4', action: 'growth.erase', metadata: { z: 'last' } });
    await addAuditRow({ at: at(T, -110_000), id: 'o5', action: 'comms.opt_out', metadata: { reason: 'STOP' } });
    const o = owner([dbProducer()]);
    expect(await o.seal({ chain: 'kiorly', actor: 'sa1', marginMs: 0, now: () => T })).toMatchObject({ sealed: true, seq: 1, rows: 5 });
    expect(await o.seal({ chain: 'comms', actor: 'sa1', marginMs: 0, now: () => T })).toMatchObject({ sealed: true, seq: 1, rows: 3 });

    const cutoff = at(T, -1); // both seals: cutoff = T (margin 0); rows <= T
    const all = (await q.query(`SELECT id, actor, action, resource, "resourceId", metadata, "createdAt" FROM "AuditLog" WHERE "createdAt" <= $1 ORDER BY "createdAt", id`, [iso(cutoff)])).rows;
    const toChain = (rows: any[], chain: 'kiorly' | 'comms') => rows.map((r) => ({ id: r.id, orgId: chain, actorId: r.actor, action: r.action, entityType: r.resource, entityId: r.resourceId ?? '', meta: r.metadata ?? null, at: new Date(r.createdAt) }));
    const kiorlyOracle = auditChain.chainOver(auditChain.GENESIS, toChain(all, 'kiorly'));
    const commsRows = all.filter((r) => String(r.action).startsWith('comms.'));
    const commsOracle = auditChain.chainOver(auditChain.GENESIS, toChain(commsRows, 'comms'));
    const kcp = (await checkpoints('kiorly'))[0]; const ccp = (await checkpoints('comms'))[0];
    expect(kcp).toMatchObject({ rowCount: kiorlyOracle.count, chainHash: kiorlyOracle.hash, prevChainHash: auditChain.GENESIS });
    expect(ccp).toMatchObject({ rowCount: commsOracle.count, chainHash: commsOracle.hash, prevChainHash: auditChain.GENESIS });
    expect(kiorlyOracle.count).toBe(5);
    expect(commsOracle.count).toBe(3);
    // metadata null (SQL NULL) is hashed as null, an object as stable-json of that object: the oracle uses the same values the DB returned
    const vk = await o.verify({ chain: 'kiorly', marginMs: 0, now: () => T });
    const vc = await o.verify({ chain: 'comms', marginMs: 0, now: () => T });
    expect(vk).toMatchObject({ ok: true, checkpoints: 1, sealedRows: 5, failures: [] });
    expect(vc).toMatchObject({ ok: true, checkpoints: 1, sealedRows: 3, failures: [] });
  });

  it('A8 (F-1 fixture): auditChain.latest is scoped to the requested chain: kiorly seq 4 wins over a larger comms seq 9; null for an empty chain', async () => {
    const T = new Date();
    await q.query(`INSERT INTO "AuditChainCheckpoint" ("id","orgId","seq","upToAt","upToId","rowCount","chainHash","prevChainHash") VALUES ('kp4','kiorly',4,$1,'k4',40,'hk4','hk3')`, [iso(at(T, -400_000))]);
    await q.query(`INSERT INTO "AuditChainCheckpoint" ("id","orgId","seq","upToAt","upToId","rowCount","chainHash","prevChainHash") VALUES ('cp9','comms',9,$1,'c9',90,'hc9','hc8')`, [iso(at(T, -100_000))]);
    const o = owner([dbProducer()]);
    const k = await o.latest({ chain: 'kiorly' });
    expect(k).toMatchObject({ orgId: 'kiorly', seq: 4, rowCount: 40 });
    expect(k?.upToAt.toISOString()).toBe(iso(at(T, -400_000)));
    const c = await o.latest({ chain: 'comms' });
    expect(c).toMatchObject({ orgId: 'comms', seq: 9, rowCount: 90 });
    await q.query(`TRUNCATE "AuditChainCheckpoint"`);
    expect(await o.latest({ chain: 'kiorly' })).toBeNull();
    await expect(o.latest({ chain: 'bogus' as never })).rejects.toThrow(/audit chain must be one of/);
  });

  it('A8: a read error is the typed AuditOwnerUnavailableError (never null / 0); an empty log is null when the owner answers', async () => {
    const down: AuditChainDb = { auditLog: prisma.auditLog as any, auditChainCheckpoint: { findMany: async () => { throw new Error('down'); }, findFirst: async () => { throw new Error('connection refused'); }, createMany: async () => { throw new Error('down'); } }, $transaction: async () => { throw new Error('down'); } };
    const o = new AuditChainOwner(down, [dbProducer()]);
    await expect(o.latest({ chain: 'kiorly' })).rejects.toBeInstanceOf(AuditOwnerUnavailableError);
    await expect(o.latest({ chain: 'kiorly' })).rejects.toMatchObject({ code: 'AUDIT_OWNER_UNAVAILABLE' });
    expect(await owner([dbProducer()]).latest({ chain: 'kiorly' })).toBeNull();
  });
});

