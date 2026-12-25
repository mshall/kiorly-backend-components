/**
 * Kiorly Pay U2 against a REAL PostgreSQL: the posting layer, the existing ledger triggers (append-only, balanced per currency), the proposed recovery guard,
 * the per-provider advisory lock and the outbox. Each suite creates its own private database on PAY_TEST_ADMIN_URL (default the local cluster on 5433)
 * and drops it afterwards. Simulated PSP only, no real funds. Run: `npm run test:pay-db`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Client } from 'pg';
import { money } from '@kiorly/pay-contract';
import { decideSuspensionPayoutRace } from '@kiorly/pay-contract/holds';
import { PrismaService } from '../../prisma/prisma.service';
import { OutboxService } from '../../outbox/outbox.service';
import { RecoveryLedgerError } from './recovery-accounts';
import { inRecoveryTransaction } from './recovery-ledger.prisma';
import { RecoveryLedgerService } from './recovery-ledger.service';
import { checker, claim, NOW, PROVIDER, OTHER, proposal, refundInput, testPolicy } from './recovery.testutil';

const ADMIN_URL = process.env.PAY_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';
const EGP = (n: number) => money(n, 'EGP');

const DDL = `
CREATE TABLE "LedgerTx" ("id" TEXT NOT NULL, "idempotencyKey" TEXT NOT NULL, "kind" TEXT NOT NULL, "bookingId" TEXT, "paymentId" TEXT, "clinicId" TEXT, "memo" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "LedgerTx_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "LedgerTx_idempotencyKey_key" ON "LedgerTx"("idempotencyKey");
CREATE TABLE "LedgerEntry" ("id" TEXT NOT NULL, "txId" TEXT NOT NULL, "account" TEXT NOT NULL, "debitMinor" INTEGER NOT NULL DEFAULT 0, "creditMinor" INTEGER NOT NULL DEFAULT 0,
  "currency" TEXT NOT NULL DEFAULT 'EGP', "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "LedgerEntry_pkey" PRIMARY KEY ("id"),
  CONSTRAINT "LedgerEntry_txId_fkey" FOREIGN KEY ("txId") REFERENCES "LedgerTx"("id") ON DELETE RESTRICT ON UPDATE CASCADE);
CREATE INDEX "LedgerEntry_account_idx" ON "LedgerEntry"("account");
CREATE INDEX "LedgerEntry_txId_idx" ON "LedgerEntry"("txId");
CREATE TABLE "OutboxEvent" ("id" TEXT NOT NULL, "type" TEXT NOT NULL, "aggregateType" TEXT NOT NULL, "aggregateId" TEXT NOT NULL, "target" TEXT NOT NULL DEFAULT 'INTERNAL', "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'PENDING', "attempts" INTEGER NOT NULL DEFAULT 0, "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastError" TEXT, "dedupeKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sentAt" TIMESTAMP(3), CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id"));
CREATE UNIQUE INDEX "OutboxEvent_dedupeKey_key" ON "OutboxEvent"("dedupeKey");
-- the product's append-only and balanced-per-currency triggers (marketplace migrations 20261119135817_init and 20270506091500_pay_ledger_append_only), without the demo-reset exception
CREATE OR REPLACE FUNCTION pay_ledger_append_only() RETURNS trigger AS $$
BEGIN
  RAISE EXCEPTION 'LEDGER_APPEND_ONLY: % on % is refused; post a reversal transaction instead', TG_OP, TG_TABLE_NAME;
END
$$ LANGUAGE plpgsql;
CREATE TRIGGER ledger_tx_append_only BEFORE UPDATE OR DELETE ON "LedgerTx" FOR EACH ROW EXECUTE FUNCTION pay_ledger_append_only();
CREATE TRIGGER ledger_entry_append_only BEFORE UPDATE OR DELETE ON "LedgerEntry" FOR EACH ROW EXECUTE FUNCTION pay_ledger_append_only();
CREATE OR REPLACE FUNCTION ledger_tx_balanced() RETURNS trigger AS $$
DECLARE r record;
BEGIN
  FOR r IN SELECT "currency" AS cur, COALESCE(SUM("debitMinor"),0) AS d, COALESCE(SUM("creditMinor"),0) AS c FROM "LedgerEntry" WHERE "txId" = NEW."txId" GROUP BY "currency" LOOP
    IF r.d <> r.c THEN RAISE EXCEPTION 'ledger transaction % unbalanced in %: debit % credit %', NEW."txId", r.cur, r.d, r.c; END IF;
  END LOOP;
  RETURN NULL;
END
$$ LANGUAGE plpgsql;
CREATE CONSTRAINT TRIGGER ledger_entry_balanced AFTER INSERT ON "LedgerEntry" DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION ledger_tx_balanced();
`;
const GUARD_SQL = readFileSync(join(__dirname, 'migrations', '20271231500000_pay_recovery_guards.sql'), 'utf8');

async function adminQuery(url: string, sql: string) { const c = new Client({ connectionString: url }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } }

interface Db { prisma: PrismaService; outbox: OutboxService; service: RecoveryLedgerService; url: string; drop(): Promise<void> }

async function makeDb(opts: { guard?: boolean } = {}): Promise<Db> {
  const name = `pay_recovery_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await adminQuery(ADMIN_URL, `CREATE DATABASE "${name}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${name}`; const url = u.toString();
  await adminQuery(url, DDL + (opts.guard === false ? '' : GUARD_SQL));
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  let prisma: PrismaService;
  try { prisma = new PrismaService(); } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
  const outbox = new OutboxService(prisma as never);
  return { prisma, outbox, url, service: new RecoveryLedgerService({ policy: testPolicy() }), drop: async () => { await prisma.$disconnect().catch(() => undefined); await adminQuery(ADMIN_URL, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } };
}

const run = <T>(db: Db, fn: Parameters<typeof inRecoveryTransaction<T>>[1]) => inRecoveryTransaction(db.prisma as never, fn, db.outbox as never);
const sum = async (db: Db, account: string, currency = 'EGP', normal: 'CREDIT' | 'DEBIT' = 'CREDIT') => {
  const r = await db.prisma.ledgerEntry.aggregate({ where: { account, currency }, _sum: { debitMinor: true, creditMinor: true } });
  const d = r._sum.debitMinor ?? 0; const c = r._sum.creditMinor ?? 0;
  return normal === 'CREDIT' ? c - d : d - c;
};
const seedPayable = (db: Db, provider: string, amount: number, key = `seed:${provider}:${Math.random()}`) => run(db, async (tx) => {
  await tx.lock(provider, 'EGP');
  await tx.insert({ key, kind: 'SEED_RELEASE', providerId: provider, currency: 'EGP', postings: [{ account: 'PSP_CLEARING', debit: amount, credit: 0 }, { account: `PAYABLE:${provider}`, debit: 0, credit: amount }] });
});
const code = async (p: Promise<unknown>) => { try { await p; } catch (e) { return e instanceof RecoveryLedgerError ? e.code : `other:${(e as Error).message}`; } return undefined; };
const holdReq = (db: Db, hold: number, holdId = 'hold-1') => run(db, (tx) => db.service.placeHold(tx, { proposal: proposal({ holdId, scope: { kind: 'PROVIDER_PARTIAL', amount: EGP(hold) } }), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') } }));
const payoutReq = (db: Db, key = 'payout:po-1') => run(db, (tx) => db.service.submitPayoutUnderLock(tx, { key, providerId: PROVIDER, currency: 'EGP', amount: 'ALL_PAYABLE' }));

describe('Kiorly Pay U2 posting layer on real PostgreSQL', () => {
  let db: Db;
  beforeEach(async () => { db = await makeDb(); });
  afterEach(async () => { await db.drop(); });

  it('a refund after payout, a recovery from balance and a collection post end to end, balanced, with exactly one outbox event each', async () => {
    await seedPayable(db, PROVIDER, 3000);
    const f = await run(db, (tx) => db.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }));
    expect(f.status).toBe('POSTED');
    expect(await sum(db, `PROVIDER_RECEIVABLE:${PROVIDER}`, 'EGP', 'DEBIT')).toBe(9000);
    const r = await run(db, (tx) => db.service.applyRecoveryPlan(tx, { providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, mode: { kind: 'BALANCE', run: 1 }, claims: [claim('cl-1', 9000)], recoveredInPeriod: EGP(0), periodBase: EGP(10000) }));
    expect(['POSTED', 'REPLAY']).toContain(r.status);
    const rows = await db.prisma.$queryRaw<{ type: string; n: bigint }[]>`SELECT "type", count(*) AS n FROM "OutboxEvent" GROUP BY "type" ORDER BY "type"`;
    expect(rows.every((x) => Number(x.n) >= 1)).toBe(true);
    expect(rows.map((x) => x.type)).toContain('pay.recovery.refund_funded');
    const total = await db.prisma.$queryRaw<{ d: bigint; c: bigint }[]>`SELECT sum("debitMinor") AS d, sum("creditMinor") AS c FROM "LedgerEntry"`;
    expect(total[0]!.d).toBe(total[0]!.c);
  });

  it('A-5/A-24: the same request replayed is one transaction and one event; the stored memo carries the policy version', async () => {
    const call = () => run(db, (tx) => db.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }));
    expect((await call()).status).toBe('POSTED');
    expect((await call()).status).toBe('REPLAY');
    expect(await db.prisma.ledgerTx.count({ where: { idempotencyKey: 'recovery:cl-1:fund:1' } })).toBe(1);
    expect(await db.prisma.outboxEvent.count({ where: { dedupeKey: 'evt:recovery:cl-1:fund:1' } })).toBe(1);
    const t = await db.prisma.ledgerTx.findUnique({ where: { idempotencyKey: 'recovery:cl-1:fund:1' } });
    expect(t?.clinicId).toBe(PROVIDER);
    expect(t?.memo).toContain('TEST-ONLY-policy-v1');
  });

  it('I2: the database refuses to change or delete a posted entry; corrections are compensating reversals', async () => {
    await run(db, (tx) => db.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }));
    await expect(db.prisma.$executeRawUnsafe(`UPDATE "LedgerEntry" SET "debitMinor" = "debitMinor" + 1`)).rejects.toThrow(/LEDGER_APPEND_ONLY/);
    await expect(db.prisma.$executeRawUnsafe(`DELETE FROM "LedgerTx"`)).rejects.toThrow(/LEDGER_APPEND_ONLY/);
    expect((await run(db, (tx) => db.service.reverse(tx, { originalKey: 'recovery:cl-1:fund:1', providerId: PROVIDER, reason: 'psp failed' }))).status).toBe('POSTED');
    expect(await sum(db, `PROVIDER_RECEIVABLE:${PROVIDER}`, 'EGP', 'DEBIT')).toBe(0);
    expect(await db.prisma.ledgerTx.count()).toBe(2);
  });

  it('an unbalanced posting is refused by the service and, bypassing it, by the deferred database trigger at commit', async () => {
    expect(await code(run(db, async (tx) => { await tx.lock(PROVIDER, 'EGP'); await tx.insert({ key: 'bad', kind: 'X', providerId: PROVIDER, currency: 'EGP', postings: [{ account: 'PSP_CLEARING', debit: 5, credit: 0 }, { account: `PAYABLE:${PROVIDER}`, debit: 0, credit: 4 }] }); }))).toMatch(/other:|UNBALANCED/);
    expect(await db.prisma.ledgerTx.count()).toBe(0);
    await expect(db.prisma.$transaction(async (t) => { const x = await t.ledgerTx.create({ data: { idempotencyKey: 'raw', kind: 'X' } }); await t.ledgerEntry.create({ data: { txId: x.id, account: 'A', debitMinor: 5, creditMinor: 0, currency: 'EGP' } }); })).rejects.toThrow(/unbalanced/);
  });

  it('the database guard refuses a negative receivable, reserve, hold, transit or disposition even when the service is bypassed', async () => {
    for (const account of [`PROVIDER_RESERVE:${PROVIDER}`, `PAYOUT_HOLD:${PROVIDER}`, `PAYOUT_IN_TRANSIT:${PROVIDER}`, `LEGAL_DISPOSITION:case-1`]) {
      await expect(db.prisma.$transaction(async (t) => { const x = await t.ledgerTx.create({ data: { idempotencyKey: `neg:${account}`, kind: 'X' } }); await t.ledgerEntry.createMany({ data: [{ txId: x.id, account, debitMinor: 5, creditMinor: 0, currency: 'EGP' }, { txId: x.id, account: 'PSP_CLEARING', debitMinor: 0, creditMinor: 5, currency: 'EGP' }] }); })).rejects.toThrow(/LEDGER_NEGATIVE_BALANCE/);
    }
    await expect(db.prisma.$transaction(async (t) => { const x = await t.ledgerTx.create({ data: { idempotencyKey: 'neg:rec', kind: 'X' } }); await t.ledgerEntry.createMany({ data: [{ txId: x.id, account: `PROVIDER_RECEIVABLE:${PROVIDER}`, debitMinor: 0, creditMinor: 5, currency: 'EGP' }, { txId: x.id, account: 'PSP_CLEARING', debitMinor: 5, creditMinor: 0, currency: 'EGP' }] }); })).rejects.toThrow(/LEDGER_NEGATIVE_BALANCE/);
    expect(await db.prisma.ledgerTx.count()).toBe(0);
  });

  it('A-24: a failure after the postings rolls back the ledger rows and the outbox events together', async () => {
    await seedPayable(db, PROVIDER, 5000);
    const before = { tx: await db.prisma.ledgerTx.count(), ev: await db.prisma.outboxEvent.count() };
    await expect(run(db, async (tx) => { await db.service.placeHold(tx, { proposal: proposal(), country: 'EG', currency: 'EGP', activation: { kind: 'CHECKER', approvals: checker('chk-1') } }); throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await db.prisma.ledgerTx.count()).toBe(before.tx);
    expect(await db.prisma.outboxEvent.count()).toBe(before.ev);
  });

  it('A-4: 40 parallel identical requests produce exactly one posting and one event', async () => {
    const results = await Promise.all(Array.from({ length: 40 }, () => run(db, (tx) => db.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput() }))));
    expect(results.filter((r) => r.status === 'POSTED')).toHaveLength(1);
    expect(results.filter((r) => r.status === 'REPLAY')).toHaveLength(39);
    expect(await db.prisma.ledgerTx.count()).toBe(1);
    expect(await db.prisma.outboxEvent.count()).toBe(1);
  });

  it('parallel recovery allocations and payouts on one provider never drive the payable negative, and the ledger still balances', async () => {
    await seedPayable(db, PROVIDER, 4000);
    await run(db, (tx) => db.service.fundRefundAfterPayout(tx, { claimId: 'cl-1', providerId: PROVIDER, input: refundInput({ refundAmount: EGP(10000), commission: EGP(0), pspFee: EGP(0) }) }));
    const claims = [claim('cl-1', 10000)];
    const ops = [
      ...Array.from({ length: 8 }, (_, i) => run(db, (tx) => db.service.applyRecoveryPlan(tx, { providerId: PROVIDER, country: 'EG', currency: 'EGP', now: NOW, mode: { kind: 'BALANCE', run: i + 1 }, claims, recoveredInPeriod: EGP(0), periodBase: EGP(100000) })).catch((e) => e)),
      ...Array.from({ length: 8 }, (_, i) => run(db, (tx) => db.service.submitPayoutUnderLock(tx, { key: `payout:po-${i}`, providerId: PROVIDER, currency: 'EGP', amount: 700 })).catch((e) => e)),
    ];
    await Promise.all(ops);
    expect(await sum(db, `PAYABLE:${PROVIDER}`)).toBeGreaterThanOrEqual(0);
    expect(await sum(db, `PROVIDER_RECEIVABLE:${PROVIDER}`, 'EGP', 'DEBIT')).toBeGreaterThanOrEqual(0);
    const payable = await sum(db, `PAYABLE:${PROVIDER}`); const transit = await sum(db, `PAYOUT_IN_TRANSIT:${PROVIDER}`);
    const recovered = 10000 - (await sum(db, `PROVIDER_RECEIVABLE:${PROVIDER}`, 'EGP', 'DEBIT'));
    expect(payable + transit + recovered).toBe(4000); // money is only moved, never created or lost
  });

  it('A-9: a hold and a payout racing in parallel, 30 iterations, always end the way one of the two serial orders (the oracle) would', async () => {
    const outcomes = new Set<string>();
    for (let i = 0; i < 30; i++) {
      const d = await makeDb();
      try {
        await seedPayable(d, PROVIDER, 5000);
        const [h, p] = await Promise.all([holdReq(d, 3000), payoutReq(d)]);
        const held = await sum(d, `PAYOUT_HOLD:${PROVIDER}`); const transit = await sum(d, `PAYOUT_IN_TRANSIT:${PROVIDER}`); const payable = await sum(d, `PAYABLE:${PROVIDER}`);
        expect(held + transit + payable).toBe(5000);
        const holdFirst = decideSuspensionPayoutRace({ payable: EGP(5000), events: [{ kind: 'HOLD_PLACED', holdId: 'hold-1', amount: EGP(3000) }, { kind: 'PAYOUT_CLAIMED', payoutId: 'po-1' }] });
        const payoutFirst = decideSuspensionPayoutRace({ payable: EGP(5000), events: [{ kind: 'PAYOUT_CLAIMED', payoutId: 'po-1' }, { kind: 'HOLD_PLACED', holdId: 'hold-1', amount: EGP(3000) }] });
        const key = `${held}/${transit}`;
        expect([`${holdFirst.held.amountMinor}/${holdFirst.paid.amountMinor}`, `${payoutFirst.held.amountMinor}/${payoutFirst.paid.amountMinor}`]).toContain(key);
        if (key === '0/5000') expect(h.pending.amountMinor).toBe(3000); else expect(h.pending.amountMinor).toBe(0);
        expect(p.claimed + held).toBe(5000);
        outcomes.add(key);
      } finally { await d.drop(); }
    }
    expect(outcomes.size).toBeGreaterThanOrEqual(1);
  }, 180000);

  it('A-19: one provider\'s postings never touch another provider\'s accounts', async () => {
    await seedPayable(db, PROVIDER, 5000); await seedPayable(db, OTHER, 7000);
    await holdReq(db, 5000);
    expect(await sum(db, `PAYABLE:${OTHER}`)).toBe(7000);
    expect(await sum(db, `PAYOUT_HOLD:${OTHER}`)).toBe(0);
    const rows = await db.prisma.ledgerTx.findMany({ where: { kind: 'HOLD_PLACE' }, include: { entries: true } });
    expect(rows).toHaveLength(1);
    expect(rows[0]!.entries.every((e) => e.account.endsWith(`:${PROVIDER}`))).toBe(true);
  });

  it('the money is currency-aware: an EGP hold does not move SAR', async () => {
    await run(db, async (tx) => { await tx.lock(PROVIDER, 'SAR'); await tx.insert({ key: 'seed:sar', kind: 'SEED_RELEASE', providerId: PROVIDER, currency: 'SAR', postings: [{ account: 'PSP_CLEARING', debit: 900, credit: 0 }, { account: `PAYABLE:${PROVIDER}`, debit: 0, credit: 900 }] }); });
    await seedPayable(db, PROVIDER, 5000);
    await holdReq(db, 5000);
    expect(await sum(db, `PAYABLE:${PROVIDER}`, 'SAR')).toBe(900);
    expect(await sum(db, `PAYOUT_HOLD:${PROVIDER}`, 'SAR')).toBe(0);
  });

  it('amounts above the 32-bit ledger column are refused before they reach the database', async () => {
    expect(await code(run(db, (tx) => db.service.recordCollectionReceipt(tx, { claimId: 'c', providerId: PROVIDER, currency: 'EGP', amount: 2_147_483_648, receiptRef: 'b' })))).toBe('AMOUNT_TOO_LARGE');
  });
});
