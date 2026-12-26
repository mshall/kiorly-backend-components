/**
 * P12-02-4b per-type retry policy against a REAL PostgreSQL database (claim SQL in both clauses, lease expiry, both delivery paths).
 * Each suite creates its own private database on OUTBOX_TEST_ADMIN_URL and drops it afterwards. Run: npm run test:outbox-db
 */
import { Client } from 'pg';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from './outbox.service';
import { claimBatch, expireExhaustedOutboxLeases } from './outbox-claim';
import { NonRetryableOutboxError, clearOutboxRetryPoliciesForTest, outboxAttemptCaps, registerOutboxRetryPolicy } from './outbox-retry-policy';

const ADMIN_URL = process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';
const DDL = `
CREATE TABLE "OutboxEvent" (
  "id" TEXT NOT NULL, "type" TEXT NOT NULL, "aggregateType" TEXT NOT NULL, "aggregateId" TEXT NOT NULL,
  "target" TEXT NOT NULL DEFAULT 'INTERNAL', "payload" JSONB NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING',
  "attempts" INTEGER NOT NULL DEFAULT 0, "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastError" TEXT,
  "dedupeKey" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sentAt" TIMESTAMP(3),
  "claimedBy" TEXT, "claimToken" TEXT, "leaseExpiresAt" TIMESTAMP(3),
  CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);`;
const TIER = 'svc.port.notify.sendDirect:hour';
const PLAIN = 'svc.port.booking.hold';

async function adminQuery(url: string, sql: string) { const c = new Client({ connectionString: url }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } }
async function makeDb() {
  const name = `outbox_policy_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await adminQuery(ADMIN_URL, `CREATE DATABASE "${name}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${name}`; const url = u.toString();
  await adminQuery(url, DDL);
  const clients: PrismaService[] = [];
  const mk = () => { const saved = process.env.DATABASE_URL; process.env.DATABASE_URL = url; try { const p = new PrismaService(); clients.push(p); return p; } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; } };
  const prisma = mk();
  return {
    prisma, mk, url,
    drop: async () => { for (const p of clients) await p.$disconnect().catch(() => undefined); await adminQuery(ADMIN_URL, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); },
  };
}
const seedRow = (p: PrismaService, id: string, type: string, attempts: number, extra = '') =>
  p.$executeRawUnsafe(`INSERT INTO "OutboxEvent" (id, type, "aggregateType", "aggregateId", payload, attempts, "nextAttemptAt", "createdAt") VALUES ('${id}', '${type}', 'X', '${id}', '{}'::jsonb, ${attempts}, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')${extra}`);
const row = async (p: PrismaService, id: string) => ((await p.$queryRawUnsafe(`SELECT * FROM "OutboxEvent" WHERE id = '${id}'`)) as any[])[0];
const withEnv = <T>(env: Record<string, string>, f: () => T): T => {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  try { return f(); } finally { for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
};

describe('P12-02-4b per-type attempt cap on real PostgreSQL', () => {
  beforeEach(() => registerOutboxRetryPolicy(TIER, { attemptCap: 18, backoffCapMs: 300_000 }));
  afterEach(() => clearOutboxRetryPoliciesForTest());

  it.each([true, false])('claimBatch (fair=%s): a tier row at attempts 8 is claimed, a default row at attempts 8 is not, a tier row at 18 is not', async (fair) => {
    const ctx = await makeDb();
    try {
      await seedRow(ctx.prisma, 't8', TIER, 8); await seedRow(ctx.prisma, 'p8', PLAIN, 8); await seedRow(ctx.prisma, 't18', TIER, 18); await seedRow(ctx.prisma, 'p7', PLAIN, 7);
      const got = await claimBatch(ctx.prisma as any, { limit: 10, leaseMs: 60_000, owner: 'o', token: 't', fair, caps: outboxAttemptCaps({ maxAttempts: 8 }) });
      expect(got.map((r) => r.id).sort()).toEqual(['p7', 't8']);
      expect(Number((await row(ctx.prisma, 't8')).attempts)).toBe(9);
    } finally { await ctx.drop(); }
  });

  it('the ops-replay variant (ids, limit 1) reads the per-type cap too', async () => {
    const ctx = await makeDb();
    try {
      await seedRow(ctx.prisma, 't8', TIER, 8);
      const got = await claimBatch(ctx.prisma as any, { limit: 1, leaseMs: 60_000, owner: 'o', token: 't', ids: ['t8'], fair: false, caps: outboxAttemptCaps({ maxAttempts: 8 }) });
      expect(got.map((r) => r.id)).toEqual(['t8']);
    } finally { await ctx.drop(); }
  });

  it('expireExhaustedOutboxLeases: a tier row at 8 survives, at 18 is DEAD; a default row at 8 is DEAD; a number argument keeps the old statement', async () => {
    const ctx = await makeDb();
    try {
      const old = `UPDATE "OutboxEvent" SET "leaseExpiresAt" = now() - interval '1 minute'`;
      await seedRow(ctx.prisma, 't8', TIER, 8); await seedRow(ctx.prisma, 't18', TIER, 18); await seedRow(ctx.prisma, 'p8', PLAIN, 8);
      await ctx.prisma.$executeRawUnsafe(old);
      const dead = await expireExhaustedOutboxLeases(ctx.prisma as any, outboxAttemptCaps({ maxAttempts: 8 }), 'all', [TIER, PLAIN]);
      expect(dead.map((d) => d.id).sort()).toEqual(['p8', 't18']);
      expect((await row(ctx.prisma, 't8')).status).toBe('PENDING');
      await seedRow(ctx.prisma, 'n8', 'other', 8); await ctx.prisma.$executeRawUnsafe(old);
      expect((await expireExhaustedOutboxLeases(ctx.prisma as any, 8)).map((d) => d.id)).toContain('n8');
    } finally { await ctx.drop(); }
  });

  it.each(['lease', 'off'])('relay mode %s: NonRetryableOutboxError marks the row DEAD on its first attempt; an ordinary error is FAILED with attempts burned one at a time', async (mode) => {
    const ctx = await makeDb();
    try {
      const svc = withEnv({ OUTBOX_CLAIM_MODE: mode, OUTBOX_JITTER: 'off' }, () => new OutboxService(ctx.mk()));
      svc.register(TIER, async (ev) => { if (ev.payload?.stale) throw new NonRetryableOutboxError('DIRECT_SEND_STALE'); throw new Error('down'); });
      await ctx.prisma.$executeRawUnsafe(`INSERT INTO "OutboxEvent" (id, type, "aggregateType", "aggregateId", payload, "nextAttemptAt", "createdAt") VALUES ('s1', '${TIER}', 'X', 's1', '{"stale":true}'::jsonb, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC'), ('f1', '${TIER}', 'X', 'f1', '{}'::jsonb, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`);
      const r = await svc.processBatch();
      expect(r).toMatchObject({ processed: 2, dead: 1, failed: 1 });
      expect(await row(ctx.prisma, 's1')).toMatchObject({ status: 'DEAD', attempts: 1, lastError: 'DIRECT_SEND_STALE' });
      expect(await row(ctx.prisma, 'f1')).toMatchObject({ status: 'FAILED', attempts: 1 });
    } finally { await ctx.drop(); }
  });

  it.each(['lease', 'off'])('relay mode %s: a tier row survives its 8th failed attempt, a default row is DEAD on it', async (mode) => {
    const ctx = await makeDb();
    try {
      const svc = withEnv({ OUTBOX_CLAIM_MODE: mode, OUTBOX_JITTER: 'off' }, () => new OutboxService(ctx.mk()));
      svc.register(TIER, async () => { throw new Error('down'); });
      svc.register(PLAIN, async () => { throw new Error('down'); });
      await seedRow(ctx.prisma, 't7', TIER, 7); await seedRow(ctx.prisma, 'p7', PLAIN, 7);
      await svc.processBatch();
      expect((await row(ctx.prisma, 't7')).status).toBe('FAILED');
      expect((await row(ctx.prisma, 'p7')).status).toBe('DEAD');
    } finally { await ctx.drop(); }
  });
});
