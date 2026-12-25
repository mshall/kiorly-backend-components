/**
 * W478 outbox claim scope against a REAL PostgreSQL database.
 *
 * Defect (measured on TEST by W467): two services share ONE `OutboxEvent` table; the relay of service B polled every row, had no handler for
 * service A's type, failed each pass (`no handler registered`), burned an attempt and drove the row to DEAD in minutes, before A's own relay won a claim.
 * Fix under test: a relay claims only rows whose type has a handler registered in ITS process (`OUTBOX_CLAIM_SCOPE=handled`, default), in the legacy
 * findMany path AND in the lease path. `OUTBOX_CLAIM_SCOPE=all` is the kill switch back to the old behaviour.
 *
 * Every suite creates its own private database on OUTBOX_TEST_ADMIN_URL and drops it afterwards. Run: npm run test:outbox-db
 */
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from './outbox.service';
import { claimBatch, expireExhaustedOutboxLeases, outboxRelayConfig } from './outbox-claim';

const ADMIN_URL = process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';

const DDL = `
CREATE TABLE "OutboxEvent" (
  "id" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "aggregateType" TEXT NOT NULL,
  "aggregateId" TEXT NOT NULL,
  "target" TEXT NOT NULL DEFAULT 'INTERNAL',
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "lastError" TEXT,
  "dedupeKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "sentAt" TIMESTAMP(3),
  CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OutboxEvent_dedupeKey_key" ON "OutboxEvent"("dedupeKey");
CREATE INDEX "OutboxEvent_status_nextAttemptAt_idx" ON "OutboxEvent"("status","nextAttemptAt");
`;
const LEASE_DDL = `ALTER TABLE "OutboxEvent" ADD COLUMN "claimedBy" TEXT, ADD COLUMN "claimToken" TEXT, ADD COLUMN "leaseExpiresAt" TIMESTAMP(3);`;

const TYPE_A = 'analytics.event.recorded.v1'; // provider-owned in production
const TYPE_B = 'marketplace.only.v1'; // marketplace-owned in production
const SECRET_MARK = 'PAYLOAD-MARKER-must-not-be-logged';

interface Ctx { url: string; prisma: PrismaService; clients: PrismaService[]; svc: (env?: Record<string, string>) => OutboxService; drop: () => Promise<void> }

async function adminQuery(url: string, sql: string) {
  const c = new Client({ connectionString: url }); await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}
function clientFor(url: string, clients: PrismaService[]): PrismaService {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  try { const p = new PrismaService(); clients.push(p); return p; } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
}
async function makeDb(lease: boolean): Promise<Ctx> {
  const name = `outbox_scope_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await adminQuery(ADMIN_URL, `CREATE DATABASE "${name}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${name}`; const url = u.toString();
  await adminQuery(url, DDL + (lease ? LEASE_DDL : ''));
  const clients: PrismaService[] = [];
  const prisma = clientFor(url, clients);
  return {
    url, prisma, clients,
    // one OutboxService per call = one "service" (own PrismaService, own handlers); env is read in the constructor
    svc: (env = {}) => {
      const saved: Record<string, string | undefined> = {};
      for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
      try { return new OutboxService(clientFor(url, clients)); } finally { for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
    },
    drop: async () => { for (const p of clients) await p.$disconnect().catch(() => undefined); await adminQuery(ADMIN_URL, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); },
  };
}
async function seed(prisma: PrismaService, rows: Array<{ id: string; type: string; aggregateId?: string; createdOffset?: number }>) {
  const base = Date.now() - 120_000;
  await (prisma as any).outboxEvent.createMany({
    data: rows.map((r, i) => ({
      id: r.id, type: r.type, aggregateType: 'Test', aggregateId: r.aggregateId ?? `agg-${r.id}`, target: 'INTERNAL',
      payload: { secret: SECRET_MARK, n: i }, status: 'PENDING', attempts: 0, nextAttemptAt: new Date(base), createdAt: new Date(base + (r.createdOffset ?? i)),
    })),
  });
}
const row = async (prisma: PrismaService, id: string): Promise<Record<string, any>> => ((await prisma.$queryRawUnsafe(`SELECT * FROM "OutboxEvent" WHERE id=$1`, id)) as Array<Record<string, any>>)[0]!;
const makeDue = (prisma: PrismaService) => prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET "nextAttemptAt" = now() - interval '1 minute' WHERE status IN ('PENDING','FAILED')`);
const logLines = (spy: jest.SpyInstance) => spy.mock.calls.map((c: unknown[]) => c.map(String).join(' '));

const ENV = ['OUTBOX_CLAIM_MODE', 'OUTBOX_CLAIM_SCOPE', 'OUTBOX_MAX_ATTEMPTS', 'OUTBOX_FOREIGN_CHECK_MS', 'OUTBOX_LEASE_MS', 'OUTBOX_HANDLER_TIMEOUT_MS', 'OUTBOX_JITTER', 'OUTBOX_BATCH_SIZE', 'OUTBOX_CONCURRENCY', 'DATA_SPLIT_ENABLED'] as const;
const saved: Record<string, string | undefined> = {};
let warn: jest.SpyInstance;
beforeEach(() => {
  for (const k of ENV) { saved[k] = process.env[k]; delete process.env[k]; }
  process.env.OUTBOX_FOREIGN_CHECK_MS = '0';
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); for (const k of ENV) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

describe.each([['off', false], ['lease', true]] as const)('claim scope, claim mode %s', (mode, lease) => {
  const modeEnv = (extra: Record<string, string> = {}) => ({ ...(lease ? { OUTBOX_CLAIM_MODE: 'lease', OUTBOX_LEASE_MS: '60000', OUTBOX_HANDLER_TIMEOUT_MS: '30000', OUTBOX_JITTER: 'off' } : {}), ...extra });

  it('two relays with disjoint handler sets on one table: a row of type A is never claimed or attempted by relay B, handled types still flow', async () => {
    const ctx = await makeDb(lease);
    try {
      const provider = ctx.svc(modeEnv()); const marketplace = ctx.svc(modeEnv());
      const seenByProvider: string[] = []; const seenByMarketplace: string[] = [];
      provider.register(TYPE_A, async (e) => { seenByProvider.push(e.id); });
      marketplace.register(TYPE_B, async (e) => { seenByMarketplace.push(e.id); });
      await seed(ctx.prisma, [
        { id: 'a1', type: TYPE_A }, { id: 'b1', type: TYPE_B }, { id: 'a2', type: TYPE_A }, { id: 'b2', type: TYPE_B }, { id: 'a3', type: TYPE_A },
      ]);
      // the marketplace relay runs first and many times: it must leave every TYPE_A row exactly as it was
      for (let i = 0; i < 12; i++) { await marketplace.processBatch(); await makeDue(ctx.prisma); }
      for (const id of ['a1', 'a2', 'a3']) {
        const r = await row(ctx.prisma, id);
        expect({ id, status: r.status, attempts: Number(r.attempts), lastError: r.lastError }).toEqual({ id, status: 'PENDING', attempts: 0, lastError: null });
      }
      expect(seenByMarketplace.sort()).toEqual(['b1', 'b2']);
      expect(seenByProvider).toEqual([]);
      // the provider relay then delivers its rows, and does not touch the (already SENT) marketplace rows
      await provider.processBatch();
      expect(seenByProvider.sort()).toEqual(['a1', 'a2', 'a3']);
      for (const id of ['a1', 'a2', 'a3', 'b1', 'b2']) expect((await row(ctx.prisma, id)).status).toBe('SENT');
      expect(seenByMarketplace.sort()).toEqual(['b1', 'b2']);
    } finally { await ctx.drop(); }
  });

  it('a poison row of a HANDLED type still fails, backs off and ends DEAD after exactly the configured attempts', async () => {
    const ctx = await makeDb(lease);
    try {
      const relay = ctx.svc(modeEnv({ OUTBOX_MAX_ATTEMPTS: '3' }));
      let calls = 0;
      relay.register(TYPE_A, async () => { calls++; throw new Error('contract refusal'); });
      await seed(ctx.prisma, [{ id: 'poison', type: TYPE_A }, { id: 'foreign', type: TYPE_B }]);
      const statuses: string[] = [];
      for (let i = 0; i < 5; i++) {
        await relay.processBatch(); statuses.push((await row(ctx.prisma, 'poison')).status); await makeDue(ctx.prisma);
      }
      expect(statuses).toEqual(['FAILED', 'FAILED', 'DEAD', 'DEAD', 'DEAD']);
      const dead = await row(ctx.prisma, 'poison');
      expect(Number(dead.attempts)).toBe(3);
      expect(dead.lastError).toBe('contract refusal');
      expect(calls).toBe(3);
      // the foreign row next to it is untouched
      const foreign = await row(ctx.prisma, 'foreign');
      expect({ status: foreign.status, attempts: Number(foreign.attempts), lastError: foreign.lastError }).toEqual({ status: 'PENDING', attempts: 0, lastError: null });
    } finally { await ctx.drop(); }
  });

  it('per-aggregate ordering of the handled rows is preserved with foreign rows interleaved', async () => {
    const ctx = await makeDb(lease);
    try {
      const relay = ctx.svc(modeEnv({ OUTBOX_CONCURRENCY: '1' }));
      const order: string[] = [];
      relay.register(TYPE_A, async (e) => { order.push(e.id); });
      await seed(ctx.prisma, [
        { id: 'x1', type: TYPE_A, aggregateId: 'agg-1', createdOffset: 1 },
        { id: 'f1', type: TYPE_B, aggregateId: 'agg-1', createdOffset: 2 },
        { id: 'x2', type: TYPE_A, aggregateId: 'agg-1', createdOffset: 3 },
        { id: 'f2', type: TYPE_B, aggregateId: 'agg-2', createdOffset: 4 },
        { id: 'y1', type: TYPE_A, aggregateId: 'agg-2', createdOffset: 5 },
        { id: 'x3', type: TYPE_A, aggregateId: 'agg-1', createdOffset: 6 },
      ]);
      await relay.processBatch(50);
      const agg1 = order.filter((id) => id.startsWith('x'));
      expect(agg1).toEqual(['x1', 'x2', 'x3']);
      expect(order).toContain('y1');
      expect(order).not.toContain('f1'); expect(order).not.toContain('f2');
    } finally { await ctx.drop(); }
  });

  it('three relays at once (two for type A, one for type B) over 60 mixed rows: every row is delivered only to a relay that handles its type (once, in lease mode)', async () => {
    const ctx = await makeDb(lease);
    try {
      const a1 = ctx.svc(modeEnv()); const a2 = ctx.svc(modeEnv()); const b = ctx.svc(modeEnv());
      const got = new Map<string, string[]>();
      const rec = (who: string) => async (e: { id: string }) => { got.set(e.id, [...(got.get(e.id) ?? []), who]); await new Promise((r) => setTimeout(r, 5)); };
      a1.register(TYPE_A, rec('a1')); a2.register(TYPE_A, rec('a2')); b.register(TYPE_B, rec('b'));
      await seed(ctx.prisma, Array.from({ length: 60 }, (_, i) => ({ id: `m${String(i).padStart(3, '0')}`, type: i % 2 ? TYPE_A : TYPE_B })));
      const drain = async (svc: OutboxService) => { for (let k = 0; k < 20; k++) { const r = await svc.processBatch(7); if (r.processed === 0) break; } };
      await Promise.all([drain(a1), drain(a2), drain(b)]);
      expect(got.size).toBe(60);
      for (const [id, who] of got) {
        const i = Number(id.slice(1));
        if (lease) expect(who).toHaveLength(1); // claim path: exactly once. The legacy path has no lease, so two relays of the SAME type may both deliver (T1 documents it); the scope fix is about foreign types.
        expect(who.every((w) => (i % 2 ? w.startsWith('a') : w === 'b'))).toBe(true);
      }
    } finally { await ctx.drop(); }
  });

  it('foreign rows are counted and logged by TYPE only (no payload), and listed in the relay stats', async () => {
    const ctx = await makeDb(lease);
    try {
      const marketplace = ctx.svc(modeEnv());
      marketplace.register(TYPE_B, async () => undefined);
      await seed(ctx.prisma, [{ id: 'a1', type: TYPE_A }, { id: 'a2', type: TYPE_A }, { id: 'b1', type: TYPE_B }]);
      await marketplace.processBatch();
      const stats = await marketplace.stats();
      expect(stats.relay.scope).toBe('handled');
      expect(stats.relay.foreignSkipped).toEqual({ [TYPE_A]: 2 });
      const lines = logLines(warn).filter((l) => l.includes('skipped foreign type'));
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain(TYPE_A);
      expect(lines[0]).toContain('2 due row');
      expect(logLines(warn).join('\n')).not.toContain(SECRET_MARK);
      // same census again: no log spam while the count is unchanged
      await marketplace.processBatch();
      expect(logLines(warn).filter((l) => l.includes('skipped foreign type'))).toHaveLength(1);
    } finally { await ctx.drop(); }
  });

  it('OUTBOX_CLAIM_SCOPE=all is the kill switch: the legacy behaviour (a foreign row is attempted and fails) is reproduced', async () => {
    const ctx = await makeDb(lease);
    try {
      const legacy = ctx.svc(modeEnv({ OUTBOX_CLAIM_SCOPE: 'all' }));
      legacy.register(TYPE_B, async () => undefined);
      await seed(ctx.prisma, [{ id: 'a1', type: TYPE_A }]);
      await legacy.processBatch();
      const r = await row(ctx.prisma, 'a1');
      expect(r.status).toBe('FAILED');
      expect(Number(r.attempts)).toBe(1);
      expect(r.lastError).toBe(`no handler registered for ${TYPE_A}`);
      expect((await legacy.stats()).relay.scope).toBe('all');
      expect((await legacy.stats()).relay.foreignSkipped).toEqual({});
    } finally { await ctx.drop(); }
  });

  it('W467 replay: a foreign-type row survives more than 8 relay passes of the other service and is then delivered by its owner', async () => {
    const ctx = await makeDb(lease);
    try {
      const marketplace = ctx.svc(modeEnv()); const provider = ctx.svc(modeEnv());
      marketplace.register(TYPE_B, async () => undefined);
      const delivered: string[] = [];
      provider.register(TYPE_A, async (e) => { delivered.push(e.id); });
      await seed(ctx.prisma, [{ id: 'a1', type: TYPE_A }]);
      for (let i = 0; i < 10; i++) { await marketplace.processBatch(); await makeDue(ctx.prisma); }
      expect((await row(ctx.prisma, 'a1')).status).toBe('PENDING');
      await provider.processBatch();
      expect(delivered).toEqual(['a1']);
      expect((await row(ctx.prisma, 'a1')).status).toBe('SENT');
    } finally { await ctx.drop(); }
  });
});

describe('claim scope, lease-only primitives', () => {
  it('claimBatch with types never returns or leases a row of another type; absent types keeps the old behaviour; an empty list claims nothing', async () => {
    const ctx = await makeDb(true);
    try {
      await seed(ctx.prisma, [{ id: 'a1', type: TYPE_A }, { id: 'b1', type: TYPE_B }]);
      const none = await claimBatch(ctx.prisma as any, { limit: 10, leaseMs: 60_000, owner: 'o', token: 't0', types: [] });
      expect(none).toEqual([]);
      const onlyB = await claimBatch(ctx.prisma as any, { limit: 10, leaseMs: 60_000, owner: 'o', token: 't1', types: [TYPE_B], fair: true });
      expect(onlyB.map((r) => r.id)).toEqual(['b1']);
      const a = await row(ctx.prisma, 'a1');
      expect({ attempts: Number(a.attempts), claimedBy: a.claimedBy, leaseExpiresAt: a.leaseExpiresAt }).toEqual({ attempts: 0, claimedBy: null, leaseExpiresAt: null });
      const unfiltered = await claimBatch(ctx.prisma as any, { limit: 10, leaseMs: 60_000, owner: 'o', token: 't2', fair: false });
      expect(unfiltered.map((r) => r.id)).toEqual(['a1']);
    } finally { await ctx.drop(); }
  });

  it('a foreign row at the attempt cap with an expired lease is NOT turned DEAD by a relay that does not handle it; its owner does', async () => {
    const ctx = await makeDb(true);
    try {
      await seed(ctx.prisma, [{ id: 'a1', type: TYPE_A }]);
      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET attempts = 8, "leaseExpiresAt" = now() - interval '1 minute' WHERE id = 'a1'`);
      expect(await expireExhaustedOutboxLeases(ctx.prisma as any, 8, 'all', [TYPE_B])).toEqual([]);
      expect((await row(ctx.prisma, 'a1')).status).toBe('PENDING');
      const dead = await expireExhaustedOutboxLeases(ctx.prisma as any, 8, 'all', [TYPE_A]);
      expect(dead.map((d) => d.id)).toEqual(['a1']);
      expect((await row(ctx.prisma, 'a1')).status).toBe('DEAD');
    } finally { await ctx.drop(); }
  });
});

describe('claim scope, lease relay service', () => {
  it('a relay does not expire (DEAD) a foreign row left at the attempt cap with an expired lease; the owning relay does', async () => {
    const ctx = await makeDb(true);
    try {
      const env = { OUTBOX_CLAIM_MODE: 'lease', OUTBOX_JITTER: 'off', OUTBOX_MAX_ATTEMPTS: '8' };
      const marketplace = ctx.svc(env); const provider = ctx.svc(env);
      marketplace.register(TYPE_B, async () => undefined);
      provider.register(TYPE_A, async () => undefined);
      await seed(ctx.prisma, [{ id: 'a1', type: TYPE_A }]);
      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET attempts = 8, "leaseExpiresAt" = now() - interval '1 minute' WHERE id = 'a1'`);
      const r = await marketplace.processBatch();
      expect(r.dead).toBe(0);
      expect((await row(ctx.prisma, 'a1')).status).toBe('PENDING');
      expect((await provider.processBatch()).dead).toBe(1);
      expect((await row(ctx.prisma, 'a1')).status).toBe('DEAD');
    } finally { await ctx.drop(); }
  });
});

describe('claim scope config', () => {
  it('defaults to handled, accepts all, rejects anything else', () => {
    expect(outboxRelayConfig({}).scope).toBe('handled');
    expect(outboxRelayConfig({ OUTBOX_CLAIM_SCOPE: ' ALL ' }).scope).toBe('all');
    expect(() => outboxRelayConfig({ OUTBOX_CLAIM_SCOPE: 'some' })).toThrow(/OUTBOX_CLAIM_SCOPE/);
    expect(outboxRelayConfig({}).foreignCheckMs).toBe(60_000);
  });
});
