/**
 * Accounting Period Engine, unit U9: the Pay adapter against a REAL PostgreSQL database (private database per suite, dropped afterwards).
 * Run: PERIOD_TEST_ADMIN_URL=postgresql://postgres:postgres@127.0.0.1:<port>/postgres npx jest --selectProjects period-db
 *
 * The fixture tables `LedgerTx` and `LedgerEntry` mirror the columns the SQL reader uses (marketplace schema models of the same name); the period tables are applied from
 * docs/accounting-period/pay-period-tables.proposal.sql, exactly the file proposed to the Pay schema owner. Synthetic data only.
 */
import fs from 'node:fs';
import path from 'node:path';
import { Client, Pool } from 'pg';
import { accountingPeriod as ap } from '@kiorly/engines';
import { verifyChain } from './chain';
import { PgPayLedgerReader } from './pg-ledger-reader';
import { PgPayPeriodStore, type SqlConnector, type SqlRunner } from './pg-store';
import { A, CUR, makeRig, REF, REF_B, T0, TZ, type Rig } from './accounting-period.testkit.testutil';

const ADMIN_URL = process.env.PERIOD_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';
const FIXTURE = `
CREATE TABLE "LedgerTx" ("id" TEXT PRIMARY KEY, "idempotencyKey" TEXT UNIQUE NOT NULL, "kind" TEXT NOT NULL, "clinicId" TEXT, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
CREATE TABLE "LedgerEntry" ("id" TEXT PRIMARY KEY, "txId" TEXT NOT NULL REFERENCES "LedgerTx"("id"), "account" TEXT NOT NULL, "debitMinor" INTEGER NOT NULL DEFAULT 0, "creditMinor" INTEGER NOT NULL DEFAULT 0, "currency" TEXT NOT NULL DEFAULT 'XTS', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP);
`;
const PROPOSAL = fs.readFileSync(path.join(__dirname, '../../docs/accounting-period/pay-period-tables.proposal.sql'), 'utf8');
const HOUR = 3_600_000;

interface Ctx { pool: Pool; db: SqlConnector; plain: SqlRunner; drop: () => Promise<void> }
async function admin(sql: string) { const c = new Client({ connectionString: ADMIN_URL }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } }
async function makeDb(): Promise<Ctx> {
  const name = `period_pay_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await admin(`CREATE DATABASE "${name}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${name}`;
  const pool = new Pool({ connectionString: u.toString(), max: 20 });
  await pool.query(FIXTURE + PROPOSAL);
  const db: SqlConnector = {
    begin: async () => {
      const c = await pool.connect(); await c.query('BEGIN'); let done = false;
      const end = async (s: string) => { if (done) return; done = true; try { await c.query(s); } finally { c.release(); } };
      return { query: (sql, p) => c.query(sql, p as never) as never, commit: () => end('COMMIT'), rollback: () => end('ROLLBACK') };
    },
  };
  return { pool, db, plain: { query: (sql, p) => pool.query(sql, p as never) as never }, drop: async () => { await pool.end(); await admin(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } };
}
let n = 0;
const post = async (q: SqlRunner, providerId: string, atMs: number, lines: Array<[string, number, number]>, opts: { currency?: string; entryCreatedMs?: number } = {}) => {
  const id = `tx${++n}`;
  await q.query(`INSERT INTO "LedgerTx" ("id","idempotencyKey","kind","clinicId","createdAt") VALUES ($1,$1,'TEST',$2,(to_timestamp($3::double precision / 1000.0) AT TIME ZONE 'UTC'))`, [id, providerId, atMs]);
  for (const [account, d, c] of lines) await q.query(`INSERT INTO "LedgerEntry" ("id","txId","account","debitMinor","creditMinor","currency","createdAt") VALUES ($1,$2,$3,$4,$5,$6,(to_timestamp($7::double precision / 1000.0) AT TIME ZONE 'UTC'))`, [`${id}-${account}`, id, account, d, c, opts.currency ?? CUR, opts.entryCreatedMs ?? atMs]);
  return id;
};

describe('Pay period adapter on real PostgreSQL', () => {
  let ctx: Ctx; let rig: Rig;
  beforeAll(async () => { ctx = await makeDb(); });
  afterAll(async () => { await ctx.drop(); });
  beforeEach(async () => {
    await ctx.pool.query(`TRUNCATE "LedgerEntry","LedgerTx" CASCADE`);
    // the append-only triggers refuse TRUNCATE-free cleanups only through DELETE/UPDATE; TRUNCATE is a test-database reset, not an application path
    await ctx.pool.query(`TRUNCATE "PeriodException","PeriodClosedFigures","PeriodCloseRun","PeriodReopenRequest","PeriodTransition","AccountingPeriod" CASCADE`);
    rig = makeRig(new PgPayPeriodStore(ctx.db), new PgPayLedgerReader(ctx.plain) as never);
  });

  describe('SQL ledger reader', () => {
    const w = (ref = REF, lockedAt: number | null = null, s = T0 - 2 * HOUR, e = T0 + 2 * HOUR) => new PgPayLedgerReader(ctx.plain).window(ref, s, e, lockedAt);
    it('sums per account and currency for ONE provider, half-open on the transaction time, never another provider', async () => {
      await post(ctx.plain, 'provider-a', T0, [['PSP_CLEARING', 5000, 0], ['HELD:provider-a', 0, 5000]]);
      await post(ctx.plain, 'provider-a', T0 + 1, [['PSP_CLEARING', 200, 0], ['PAYABLE:provider-a', 0, 200]]);
      await post(ctx.plain, 'provider-b', T0, [['PSP_CLEARING', 999, 0], ['HELD:provider-b', 0, 999]]); // another provider
      await post(ctx.plain, 'provider-a', T0 + 2 * HOUR, [['PSP_CLEARING', 7, 0], ['HELD:provider-a', 0, 7]]); // exactly the end instant: excluded
      await post(ctx.plain, 'provider-a', T0 - 2 * HOUR, [['PSP_CLEARING', 3, 0], ['HELD:provider-a', 0, 3]]); // exactly the start instant: included
      const r = await w();
      const by = Object.fromEntries(r.accounts.map((a) => [`${a.account}|${a.currency}`, a]));
      expect(by['PSP_CLEARING|XTS']).toMatchObject({ debitMinor: 5203, creditMinor: 0, entryCount: 3 });
      expect(by['HELD:provider-a|XTS']).toMatchObject({ debitMinor: 0, creditMinor: 5003 });
      expect(r.accounts.some((a) => a.account.includes('provider-b'))).toBe(false);
      expect(r.txCount).toBe(3); expect(r.unbalancedTx).toEqual([]); expect(r.mixedCurrencyTx).toEqual([]);
    });
    it('reports a tx that is not balanced per currency and a tx that mixes currencies', async () => {
      const bad = await post(ctx.plain, 'provider-a', T0, [['PSP_CLEARING', 900, 0], ['HELD:provider-a', 0, 100]]);
      const mixed = `tx${++n}`;
      await ctx.plain.query(`INSERT INTO "LedgerTx" ("id","idempotencyKey","kind","clinicId","createdAt") VALUES ($1,$1,'TEST','provider-a',(to_timestamp($2::double precision / 1000.0) AT TIME ZONE 'UTC'))`, [mixed, T0]);
      await ctx.plain.query(`INSERT INTO "LedgerEntry" ("id","txId","account","debitMinor","creditMinor","currency") VALUES ('m1',$1,'PSP_CLEARING',10,0,'XTS'),('m2',$1,'HELD:provider-a',0,10,'XTZ')`, [mixed]);
      const r = await w();
      expect(r.unbalancedTx).toEqual(expect.arrayContaining([{ txId: bad, currency: CUR, differenceMinor: 800 }]));
      expect(r.mixedCurrencyTx).toEqual([mixed]);
    });
    it('names a transaction dated inside the window whose entries were created after the lock (explicit backdating)', async () => {
      await post(ctx.plain, 'provider-a', T0, [['PSP_CLEARING', 50, 0], ['HELD:provider-a', 0, 50]], { entryCreatedMs: T0 });
      const late = await post(ctx.plain, 'provider-a', T0 + 5, [['PSP_CLEARING', 70, 0], ['HELD:provider-a', 0, 70]], { entryCreatedMs: T0 + HOUR });
      expect((await w(REF, T0 + 1000)).lateTx).toEqual([{ txId: late, currency: CUR, valueMinor: 70 }]);
      expect((await w(REF, null)).lateTx).toEqual([]);
    });
    it('is read only: the reader never changes a row', async () => {
      await post(ctx.plain, 'provider-a', T0, [['PSP_CLEARING', 5, 0], ['HELD:provider-a', 0, 5]]);
      const before = (await ctx.pool.query(`SELECT count(*)::int AS n, sum("debitMinor")::int AS d FROM "LedgerEntry"`)).rows[0];
      await w(); await w(REF, T0);
      expect((await ctx.pool.query(`SELECT count(*)::int AS n, sum("debitMinor")::int AS d FROM "LedgerEntry"`)).rows[0]).toEqual(before);
    });
  });

  describe('lifecycle through the SQL store', () => {
    const create = async () => ((await rig.svc.createPeriods(REF, [ap.dailyPeriodOf(T0, TZ)], A.fm)) as { ok: true; value: Array<{ id: string }> }).value[0]!.id;
    it('closes a day with two people, persists the figures, and the chain read back from the database verifies', async () => {
      const id = await create();
      await post(ctx.plain, 'provider-a', T0, [['PSP_CLEARING', 4000, 0], ['HELD:provider-a', 0, 4000]]);
      const step = async (event: ap.PeriodEvent, actor: ap.Actor, v: number, key: string) => { const t = await rig.svc.transition(REF, { periodId: id, event, expectedVersion: v, idempotencyKey: key, actor }); if (!t.ok) throw new Error(`${event}: ${t.code}`); return t.value.period; };
      await step('SOFT_CLOSE', A.acc, 1, 'a'); await rig.svc.runReadiness(REF, id, A.acc);
      await step('SUBMIT_FOR_REVIEW', A.acc, 2, 'b');
      const locked = await step('APPROVE_CLOSE', A.fm, 3, 'c');
      expect(locked).toMatchObject({ state: 'HARD_CLOSED', version: 4 });
      const rows = await rig.store.readAudit(REF.ledgerId);
      expect(verifyChain(rows)).toMatchObject({ ok: true });
      expect(rows.map((r) => r.seq)).toEqual(rows.map((_, i) => i + 1));
      const fig = (await ctx.pool.query(`SELECT "closeVersion","fingerprint","figures" FROM "PeriodClosedFigures" WHERE "periodId"=$1 ORDER BY "closeVersion"`, [id])).rows;
      expect(fig.map((f) => f.closeVersion)).toEqual([2, 4]); expect(fig[0].fingerprint).toBe(fig[1].fingerprint); // nothing posted between the soft close and the approval
      expect(fig[1].figures.txCount).toBe(1);
      const again = await rig.svc.transition(REF, { periodId: id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
      expect(again).toMatchObject({ ok: true, value: { replay: true } });
      expect((await rig.store.readAudit(REF.ledgerId)).length).toBe(rows.length);
    });
    it('a throwing unit of work rolls back every row it wrote, including its audit row', async () => {
      await create();
      const before = (await rig.store.readAudit(REF.ledgerId)).length;
      await expect(rig.store.withLedgerLock(REF.tenantId, REF.ledgerId, async (tx) => { await rig.svc.audit(tx, REF, { kind: 'REFUSAL', periodId: null, actor: A.fm, code: 'X' }); throw new Error('boom'); })).rejects.toThrow('boom');
      expect((await rig.store.readAudit(REF.ledgerId)).length).toBe(before);
    });
    it('compare-and-set on the version: a stale update changes nothing', async () => {
      const id = await create();
      const ok = await rig.store.withLedgerLock(REF.tenantId, REF.ledgerId, async (tx) => { const p = (await tx.getPeriod(id))!; return tx.updatePeriod({ ...p, state: 'SOFT_CLOSED', version: 2 }, 99); });
      expect(ok).toBe(false);
      expect((await rig.svc.getPeriod(REF, id))!.state).toBe('OPEN');
    });
    it('a period of (ledger, kind, local start) is unique in the database as well', async () => {
      await create();
      await expect(rig.store.withLedgerLock(REF.tenantId, REF.ledgerId, async (tx) => { const [p] = await tx.listPeriods(REF.ledgerId); await tx.insertPeriod({ ...p!, id: 'dup' }); })).rejects.toThrow(/duplicate key|unique/i);
    });
    it('tenant isolation in SQL: another tenant sees no period, cannot transition it, and cannot read it by guessing the ledger id', async () => {
      const id = await create();
      expect(await rig.svc.getPeriod(REF_B, id)).toBeNull();
      expect(await rig.svc.listPeriods(REF_B)).toEqual([]);
      expect(await rig.svc.transition(REF_B, { periodId: id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'x', actor: A.acc })).toMatchObject({ ok: false, code: 'PERIOD_NOT_FOUND' });
      expect(await rig.svc.listPeriods({ tenantId: 'tenant-b', ledgerId: REF.ledgerId, providerId: 'provider-b' })).toEqual([]);
    });
  });

  describe('append-only triggers (A-11)', () => {
    it('refuse UPDATE and DELETE on the audit, close-run, closed-figures and exception tables; the period row itself stays updatable', async () => {
      const id = ((await rig.svc.createPeriods(REF, [ap.dailyPeriodOf(T0, TZ)], A.fm)) as { ok: true; value: Array<{ id: string }> }).value[0]!.id;
      await rig.svc.transition(REF, { periodId: id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
      await rig.svc.runReadiness(REF, id, A.acc);
      await ctx.pool.query(`INSERT INTO "PeriodException" ("id","tenantId","closeRunId","periodId","check","currency","amountMinor","justification","acceptedBy","acceptedRole","expiresAtMs") SELECT 'e1',"tenantId","id","periodId",'PAYMENT_SETTLEMENT_DRIFT','XTS',1,'j','u','FINANCE_MANAGER',1 FROM "PeriodCloseRun" LIMIT 1`);
      for (const [table, set] of [['PeriodTransition', `"code"='X'`], ['PeriodCloseRun', `"canFinalise"=false`], ['PeriodClosedFigures', `"fingerprint"='x'`], ['PeriodException', `"justification"='x'`]] as const) {
        await expect(ctx.pool.query(`UPDATE "${table}" SET ${set}`)).rejects.toThrow(/APPEND_ONLY/);
        await expect(ctx.pool.query(`DELETE FROM "${table}"`)).rejects.toThrow(/APPEND_ONLY/);
      }
      await expect(ctx.pool.query(`UPDATE "AccountingPeriod" SET "label"='renamed'`)).resolves.toBeDefined();
    });
  });

  describe('concurrency (A-5)', () => {
    /** A Pay writer: opens ITS transaction, asks the guard with `join` (so the advisory lock is held until commit), writes the ledger row, commits. A refusal rolls back. */
    async function guardedPost(r: Rig, tag: string, actor: ap.Actor = A.acc) {
      const tx = await ctx.db.begin();
      try {
        const g = await r.guard.check({ ref: REF, occurredAtMs: T0, intent: 'POST', actor, site: 'test.capture', timeZone: TZ, join: tx });
        if (!g.allow) { await tx.rollback(); return 'REFUSED' as const; }
        await tx.query(`SELECT pg_sleep(0.03)`); // widen the window between the decision and the write
        await post(tx, 'provider-a', T0 + Math.floor(Math.random() * 1000), [['PSP_CLEARING', 100, 0], [`HELD:${tag}`, 0, 100]]);
        await tx.commit(); return 'POSTED' as const;
      } catch (e) { await tx.rollback().catch(() => undefined); throw e; }
    }
    it('N parallel guarded postings racing the approval: each is inside the frozen figures or refused, never missing from them', async () => {
      rig.mode.current = 'ENFORCE';
      const id = ((await rig.svc.createPeriods(REF, [ap.dailyPeriodOf(T0, TZ)], A.fm)) as { ok: true; value: Array<{ id: string }> }).value[0]!.id;
      await rig.svc.transition(REF, { periodId: id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
      await rig.svc.runReadiness(REF, id, A.acc);
      const posters = Array.from({ length: 30 }, (_, i) => guardedPost(rig, `p${i}`)); // finance roles may post into a soft-closed day (labelled), so the race is real
      const closer = (async () => {
        await new Promise((r) => setTimeout(r, 40));
        const run = await rig.svc.runReadiness(REF, id, A.acc); if (!run.ok) throw new Error(run.code);
        const sub = await rig.svc.transition(REF, { periodId: id, event: 'SUBMIT_FOR_REVIEW', expectedVersion: 2, idempotencyKey: 'b2', actor: A.acc }); if (!sub.ok) throw new Error(sub.code);
        return rig.svc.transition(REF, { periodId: id, event: 'APPROVE_CLOSE', expectedVersion: 3, idempotencyKey: 'c2', actor: A.fm });
      })();
      const results = await Promise.all(posters); const closed = await closer;
      expect(closed.ok).toBe(true);
      const p = await rig.svc.getPeriod(REF, id);
      const committed = (await ctx.pool.query(`SELECT count(DISTINCT "txId")::int AS n, coalesce(sum("debitMinor"),0)::int AS d FROM "LedgerEntry"`)).rows[0];
      expect(results.filter((x) => x === 'POSTED').length).toBe(committed.n);
      expect(p!.state).toBe('HARD_CLOSED');
      const fig = (await ctx.pool.query(`SELECT "figures" FROM "PeriodClosedFigures" WHERE "periodId"=$1 ORDER BY "closeVersion" DESC LIMIT 1`, [id])).rows[0].figures;
      // the invariant: everything committed is inside the frozen figures; nothing committed after the lock
      expect(fig.txCount).toBe(committed.n);
      expect(fig.accounts.filter((a: { account: string }) => a.account === 'PSP_CLEARING').reduce((t: number, a: { debitMinor: number }) => t + a.debitMinor, 0)).toBe(committed.d);
      expect(committed.n + results.filter((x) => x === 'REFUSED').length).toBe(30);
      // advisory locks are not FIFO, so how many postings land before or after the lock varies between runs; the invariant above holds for every split, and the next test pins the after-lock refusal deterministically
      expect(results.includes('POSTED')).toBe(true);
      expect(verifyChain(await rig.store.readAudit(REF.ledgerId))).toMatchObject({ ok: true });
    });
    it('after the lock, a post is refused with the code and the refusal row chains (written after the caller rolled back)', async () => {
      rig.mode.current = 'ENFORCE';
      const id = ((await rig.svc.createPeriods(REF, [ap.dailyPeriodOf(T0, TZ)], A.fm)) as { ok: true; value: Array<{ id: string }> }).value[0]!.id;
      await rig.svc.transition(REF, { periodId: id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'a', actor: A.acc });
      await rig.svc.runReadiness(REF, id, A.acc);
      await rig.svc.transition(REF, { periodId: id, event: 'SUBMIT_FOR_REVIEW', expectedVersion: 2, idempotencyKey: 'b', actor: A.acc });
      await rig.svc.transition(REF, { periodId: id, event: 'APPROVE_CLOSE', expectedVersion: 3, idempotencyKey: 'c', actor: A.fm });
      const c = { ref: REF, occurredAtMs: T0, intent: 'POST' as const, actor: A.acc, site: 'test.capture', timeZone: TZ };
      const tx = await ctx.db.begin(); const g = await rig.guard.check({ ...c, join: tx }); await tx.rollback();
      expect(g).toMatchObject({ allow: false, code: 'POSTING_PERIOD_CLOSED' });
      if (!g.allow) await rig.guard.recordRefusal(c, g);
      const rows = await rig.store.readAudit(REF.ledgerId);
      expect(rows.filter((r) => r.kind === 'GUARD_REFUSAL')).toHaveLength(1);
      expect(verifyChain(rows)).toMatchObject({ ok: true });
      expect((await ctx.pool.query(`SELECT count(*)::int AS n FROM "LedgerTx"`)).rows[0].n).toBe(0);
    });
    it('double close with the same key is idempotent under contention: one transition, the rest replays', async () => {
      const id = ((await rig.svc.createPeriods(REF, [ap.dailyPeriodOf(T0, TZ)], A.fm)) as { ok: true; value: Array<{ id: string }> }).value[0]!.id;
      const rs = await Promise.all([1, 2, 3, 4, 5].map(() => rig.svc.transition(REF, { periodId: id, event: 'SOFT_CLOSE', expectedVersion: 1, idempotencyKey: 'same', actor: A.acc })));
      expect(rs.every((x) => x.ok)).toBe(true);
      expect(rs.filter((x) => x.ok && !x.value.replay)).toHaveLength(1);
      expect((await rig.svc.getPeriod(REF, id))!.version).toBe(2);
      expect((await rig.store.readAudit(REF.ledgerId)).filter((r) => r.kind === 'TRANSITION')).toHaveLength(1);
    });
    it('the lock is per ledger: two ledgers proceed independently while one ledger serialises', async () => {
      const slow = (ref: typeof REF) => rig.store.withLedgerLock(ref.tenantId, ref.ledgerId, async () => { await new Promise((r) => setTimeout(r, 150)); });
      const t0 = Date.now(); await Promise.all([slow(REF), slow(REF_B)]); const parallel = Date.now() - t0;
      const t1 = Date.now(); await Promise.all([slow(REF), slow(REF)]); const serial = Date.now() - t1;
      expect(parallel).toBeLessThan(280); expect(serial).toBeGreaterThanOrEqual(290);
    });
  });
});
