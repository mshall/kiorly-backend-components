/**
 * P12-02-4a (W955) part 3: PgRateLimiter and the sendDirect/sendSecure budget order against a REAL PostgreSQL database (synthetic keys only, no real data).
 * Every run creates its own private database on LIMITER_TEST_ADMIN_URL (REQUIRED: unset = skipped), creates the one table it needs, and DROPS the database afterwards.
 * Run: npm run test:limiter-db   (only when the host load is under 40)
 */
import { Client, Pool } from 'pg';
import { PgRateLimiter, type RawSql } from './rate-limit';
import { spendDirectSendBudget } from '../service-ports/direct-send-budget';
import { PortError } from '../service-ports/port-contract';

// no default URL: a default could point at another cluster. Unset = the suite is skipped.
const ADMIN_URL = process.env.LIMITER_TEST_ADMIN_URL ?? '';
const maybe = ADMIN_URL ? describe : describe.skip;
const DDL = `CREATE TABLE "RateLimitBucket" ("key" TEXT NOT NULL, "windowStart" TIMESTAMP(3) NOT NULL, "count" INTEGER NOT NULL, "expiresAt" TIMESTAMP(3) NOT NULL, CONSTRAINT "RateLimitBucket_pkey" PRIMARY KEY ("key","windowStart")); CREATE INDEX "RateLimitBucket_expiresAt_idx" ON "RateLimitBucket"("expiresAt");`;
const HOUR = 3_600_000;

async function adminQuery(url: string, sql: string) { const c = new Client({ connectionString: url }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } }

let name = '', pool: Pool, db: RawSql, limiter: PgRateLimiter;
const countOf = async (like: string): Promise<number> => Number(((await pool.query(`SELECT COALESCE(SUM("count"),0) AS n FROM "RateLimitBucket" WHERE "key" LIKE $1`, [like])).rows[0] as { n: string }).n);

beforeAll(async () => {
  if (!ADMIN_URL) return;
  name = `limiter_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await adminQuery(ADMIN_URL, `CREATE DATABASE "${name}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${name}`;
  await adminQuery(u.toString(), DDL);
  pool = new Pool({ connectionString: u.toString(), max: 12 });
  db = { $queryRawUnsafe: async <T,>(q: string, ...v: any[]) => (await pool.query(q, v)).rows as T, $executeRawUnsafe: async (q: string, ...v: any[]) => (await pool.query(q, v)).rowCount ?? 0 };
  limiter = new PgRateLimiter(db);
});
afterAll(async () => { if (!ADMIN_URL) return; await pool?.end().catch(() => undefined); if (name) await adminQuery(ADMIN_URL, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); });
beforeEach(async () => { if (ADMIN_URL) await limiter.reset(); });

maybe('PgRateLimiter on a real database', () => {
  it('admits exactly `limit` of 40 truly concurrent hits (atomic upsert, no over-admission)', async () => {
    const res = await Promise.all(Array.from({ length: 40 }, () => limiter.hit('k:conc', 10, HOUR)));
    expect(res.filter((r) => r.ok)).toHaveLength(10);
    expect(await countOf('k:conc|%')).toBe(10);
  });
  it('a refused hit is not counted and the peek never counts', async () => {
    for (let n = 0; n < 3; n++) await limiter.hit('k:peek', 3, HOUR);
    expect((await limiter.hit('k:peek', 3, HOUR)).ok).toBe(false);
    expect((await limiter.blocked('k:peek', 3, HOUR)).ok).toBe(false);
    expect((await limiter.blocked('k:fresh', 3, HOUR)).ok).toBe(true);
    expect(await countOf('k:peek|%')).toBe(3);
    expect(await countOf('k:fresh|%')).toBe(0);
  });
});

maybe('sendSecure budget order on a real database (R3, N1)', () => {
  const req = (hash = 'h_recipient_a') => ({ op: 'sendSecure' as const, purpose: 'LEAD_REVEAL_OTP', caller: 'marketplace', recipientHash: hash });
  it('three sends pass, the fourth is a 429, and the retry at the cap is refused again with nothing more spent', async () => {
    for (let n = 0; n < 3; n++) await spendDirectSendBudget(limiter, req());
    const spentBefore = await countOf('%');
    const e1 = await spendDirectSendBudget(limiter, req()).catch((e) => e);
    expect(e1).toBeInstanceOf(PortError); expect(e1).toMatchObject({ status: 429, cacheable: false });
    const e2 = await spendDirectSendBudget(limiter, req()).catch((e) => e);
    expect(e2).toMatchObject({ status: 429 });
    expect(await countOf('%')).toBe(spentBefore);
  });
  it('a refused request never marks its recipient as seen (first-seen key spent last)', async () => {
    for (let n = 0; n < 3; n++) await spendDirectSendBudget(limiter, req('h_a'));
    await spendDirectSendBudget(limiter, req('h_a')).catch(() => undefined);
    // exhaust the caller-per-minute scope with other recipients' budgets untouched is not needed: use a second recipient whose OWN scope is full
    for (let n = 0; n < 3; n++) await spendDirectSendBudget(limiter, req('h_b'));
    const newBefore = await countOf('new:%'); const firstBefore = await countOf('first:%');
    await spendDirectSendBudget(limiter, req('h_b')).catch(() => undefined);
    expect(await countOf('new:%')).toBe(newBefore);
    expect(await countOf('first:%')).toBe(firstBefore);
  });
  it('two requests racing for ONE new recipient: neither is a 429 (a refused first-seen hit means already seen), first-seen is spent once', async () => {
    const out = await Promise.all([spendDirectSendBudget(limiter, req('h_race')), spendDirectSendBudget(limiter, req('h_race'))]);
    expect(out).toHaveLength(2);
    expect(await countOf('first:%h_race|%')).toBe(1);
  });
});
