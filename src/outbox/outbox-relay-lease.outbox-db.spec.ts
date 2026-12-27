/**
 * AH-C5 (C5-01/02/03) outbox relay claim/lease tests T1..T14 against a REAL PostgreSQL database.
 *
 * Why real Postgres: FOR UPDATE SKIP LOCKED, now() as the lease clock, fencing through claimToken and the heartbeat
 * cannot be proven with a mock. Every suite creates its OWN private database on the admin URL
 * (OUTBOX_TEST_ADMIN_URL, default the local dev cluster on 5433) and drops it afterwards, so concurrent runs never
 * share rows. The OutboxEvent DDL mirrors the product schema; the three lease columns are added only when a test
 * asks for the NEW schema (the product repos own the migration, not this package).
 *
 * Run: npm run test:outbox-db
 */
import { Client } from 'pg';
import { Logger } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from './outbox.service';
import { JobLeader, type JobLeaderClient } from '../common/job-leader';
import { processXdbOutbox } from './data-split/cross-db-events';

const ADMIN_URL = process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const deferred = <T = void>() => { let resolve!: (v: T | PromiseLike<T>) => void; let reject!: (e: unknown) => void; const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; }); return { promise, resolve, reject }; };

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
CREATE INDEX "OutboxEvent_aggregateType_aggregateId_idx" ON "OutboxEvent"("aggregateType","aggregateId");
CREATE TABLE "InboxEvent" (
  "id" TEXT NOT NULL,
  "consumer" TEXT NOT NULL,
  "eventId" TEXT NOT NULL,
  "sourceDb" TEXT NOT NULL,
  "type" TEXT NOT NULL,
  "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RECEIVED',
  "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
  "processedAt" TIMESTAMP(3),
  CONSTRAINT "InboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InboxEvent_consumer_eventId_key" ON "InboxEvent"("consumer","eventId");
CREATE TABLE "KvState" (
  "key" TEXT NOT NULL,
  "value" JSONB NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "KvState_pkey" PRIMARY KEY ("key")
);
`;
const LEASE_DDL = `ALTER TABLE "OutboxEvent" ADD COLUMN "claimedBy" TEXT, ADD COLUMN "claimToken" TEXT, ADD COLUMN "leaseExpiresAt" TIMESTAMP(3);`;

interface TestDb {
  url: string;
  name: string;
  prisma: PrismaService;
  db: () => PrismaService;
  drop: () => Promise<void>;
}

async function adminQuery(url: string, sql: string) {
  const c = new Client({ connectionString: url }); await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

async function makeDb(opts: { leaseColumns?: boolean } = {}): Promise<TestDb> {
  const name = `outbox_lease_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await adminQuery(ADMIN_URL, `CREATE DATABASE "${name}"`);
  const url = (() => { const u = new URL(ADMIN_URL); u.pathname = `/${name}`; return u.toString(); })();
  const c = new Client({ connectionString: url }); await c.connect();
  try { await c.query(DDL); if (opts.leaseColumns !== false) await c.query(LEASE_DDL); } finally { await c.end(); }
  const clients: PrismaService[] = [];
  const savedUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  const db = () => { const p = new PrismaService(); clients.push(p); return p; };
  let first: PrismaService;
  try { first = db(); } finally { if (savedUrl === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = savedUrl; }
  return {
    url, name, prisma: first, db,
    drop: async () => {
      for (const p of clients) await p.$disconnect().catch(() => undefined);
      await adminQuery(ADMIN_URL, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    },
  };
}

/**
 * Create an extra PrismaService bound to the SAME url without touching process.env for other tests.
 * PrismaService reads DATABASE_URL in its constructor, so the swap is synchronous and restored immediately.
 */
function clientFor(url: string, clients: PrismaService[]): PrismaService {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  try { const p = new PrismaService(); clients.push(p); return p; } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
}

async function seedRows(prisma: PrismaService, n: number, opts: { type?: string; target?: string; i?: number } = {}) {
  const base = Date.now() - 60_000;
  const data = Array.from({ length: n }, (_, k) => ({
    id: `ob-${String((opts.i ?? 0) + k).padStart(4, '0')}`,
    type: opts.type ?? 'test.event',
    aggregateType: 'Test',
    aggregateId: `agg-${String((opts.i ?? 0) + k).padStart(4, '0')}`,
    target: opts.target ?? 'INTERNAL',
    payload: { n: k },
    status: 'PENDING',
    attempts: 0,
    nextAttemptAt: new Date(base),
    createdAt: new Date(base + (opts.i ?? 0) + k),
  }));
  await (prisma as any).outboxEvent.createMany({ data });
}

const ENV_KEYS = ['OUTBOX_CLAIM_MODE', 'OUTBOX_LEASE_MS', 'OUTBOX_HANDLER_TIMEOUT_MS', 'OUTBOX_CONCURRENCY', 'OUTBOX_BATCH_SIZE', 'OUTBOX_JITTER', 'OUTBOX_MAX_ATTEMPTS', 'JOBS_ENABLED', 'JOBS_ONLY', 'JOBS_EXCLUDE', 'JOBS_RELAY', 'JOBS_SINGLETON', 'DATA_SPLIT_ENABLED', 'DATABASE_URL_MARKETPLACE', 'DATABASE_URL_PROVIDER', 'DATABASE_URL_PLATFORM'] as const;
const savedEnv: Record<string, string | undefined> = {};
const warnOf = () => (Logger.prototype.warn as unknown as jest.Mock).mock.calls.map((c: unknown[]) => c.map(String).join(' '));
beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  for (const k of ENV_KEYS) delete process.env[k];
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => { jest.restoreAllMocks(); for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

const readRow = async (prisma: PrismaService, id: string): Promise<Record<string, any>> => ((await prisma.$queryRawUnsafe(`SELECT * FROM "OutboxEvent" WHERE id=$1`, id)) as Array<Record<string, any>>)[0]!;

describe('T1: two OutboxService instances on one database, 200 due rows', () => {
  it('lease mode delivers every id exactly once (sum sent = 200); the default off mode reproduces duplicates', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    const clients: PrismaService[] = [ctx.prisma];
    try {
      // ── lease mode: exactly once ───────────────────────────────────────────────────────────────────────────────
      await seedRows(ctx.prisma, 200);
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '60000';
      process.env.OUTBOX_HANDLER_TIMEOUT_MS = '30000';
      const a = new OutboxService(clientFor(ctx.url, clients));
      const b = new OutboxService(clientFor(ctx.url, clients));
      const deliveries = new Map<string, number>();
      let inFlight = 0, maxInFlight = 0;
      const handler = async (e: { id: string }) => {
        deliveries.set(e.id, (deliveries.get(e.id) ?? 0) + 1);
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        await sleep(20 + Math.floor(Math.random() * 31));
        inFlight--;
      };
      a.register('test.event', handler); b.register('test.event', handler);
      const drain = async (svc: OutboxService) => {
        let sent = 0;
        for (let round = 0; round < 80; round++) {
          const r = await svc.processBatch(25);
          sent += r.sent;
          if (r.processed === 0) break;
        }
        return sent;
      };
      const [sentA, sentB] = await Promise.all([drain(a), drain(b)]);
      const duplicates = [...deliveries.entries()].filter(([, n]) => n > 1);
      expect(duplicates).toEqual([]);
      expect(deliveries.size).toBe(200);
      expect([...deliveries.values()].every((n) => n === 1)).toBe(true);
      expect(sentA + sentB).toBe(200);
      expect(a.ownerId).not.toBe(b.ownerId);
      expect(maxInFlight).toBeGreaterThan(1); // bounded concurrency actually runs rows in parallel (<= 4 per instance)
      expect(maxInFlight).toBeLessThanOrEqual(8);

      // ── default mode (off, and an unknown env is never assumed to be lease): duplicates reproduce ───────────────
      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET status='PENDING', attempts=0, "sentAt"=NULL, "nextAttemptAt"=now() - interval '1 minute'`);
      delete process.env.OUTBOX_CLAIM_MODE;
      const aOff = new OutboxService(clientFor(ctx.url, clients));
      const bOff = new OutboxService(clientFor(ctx.url, clients));
      const offDeliveries = new Map<string, number>();
      const offHandler = async (e: { id: string }) => {
        offDeliveries.set(e.id, (offDeliveries.get(e.id) ?? 0) + 1);
        await sleep(20 + Math.floor(Math.random() * 31));
      };
      aOff.register('test.event', offHandler); bOff.register('test.event', offHandler);
      await Promise.all([drain(aOff), drain(bOff)]);
      const offDuplicates = [...offDeliveries.entries()].filter(([, n]) => n > 1);
      expect(offDuplicates.length).toBeGreaterThan(0);
    } finally { await ctx.drop(); }
  });
});

describe('T3: crash mid-claim (instance A claims and never completes)', () => {
  it('B cannot claim before the lease expires; after expiry B claims and delivers once; row SENT, attempts = 2', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    const clients: PrismaService[] = [ctx.prisma];
    try {
      await seedRows(ctx.prisma, 1);
      const id = 'ob-0000';
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '60000';
      process.env.OUTBOX_HANDLER_TIMEOUT_MS = '30000';
      const a = new OutboxService(clientFor(ctx.url, clients));
      const b = new OutboxService(clientFor(ctx.url, clients));
      const aStarted = deferred();
      const releaseA = deferred();
      const delivered: string[] = [];
      a.register('test.event', async () => { aStarted.resolve(); await releaseA.promise; });
      b.register('test.event', async (e: { id: string }) => { delivered.push(e.id); });

      const passA = a.processBatch(10);
      await aStarted.promise;
      // The core of T3: while A's lease is live, B must not see the row at all.
      const before = await b.processBatch(10);
      expect(before).toEqual({ processed: 0, sent: 0, failed: 0, dead: 0 });
      expect(delivered).toEqual([]);

      // A holds a lease on the row (claimedBy, token, future leaseExpiresAt, attempts already 1)
      const held = (await ctx.prisma.$queryRawUnsafe(`SELECT "claimedBy", "claimToken", "leaseExpiresAt", attempts, status FROM "OutboxEvent" WHERE id=$1`, id)) as Array<Record<string, unknown>>;
      expect(held[0].claimedBy).toBe(a.ownerId);
      expect(typeof held[0].claimToken).toBe('string');
      expect(new Date(held[0].leaseExpiresAt as string).getTime()).toBeGreaterThan(Date.now());
      expect(Number(held[0].attempts)).toBe(1);

      // expiry without sleeping: move the lease into the past with the database clock
      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET "leaseExpiresAt" = now() - interval '1 second' WHERE id=$1`, id);
      const after = await b.processBatch(10);
      expect(after.sent).toBe(1);
      expect(delivered).toEqual([id]);
      const row = (await ctx.prisma.$queryRawUnsafe(`SELECT status, attempts, "claimedBy", "claimToken", "leaseExpiresAt" FROM "OutboxEvent" WHERE id=$1`, id)) as Array<Record<string, unknown>>;
      expect(row[0].status).toBe('SENT');
      expect(Number(row[0].attempts)).toBe(2);
      expect(row[0].claimedBy).toBeNull();
      expect(row[0].claimToken).toBeNull();
      expect(row[0].leaseExpiresAt).toBeNull();

      // A wakes up after losing the lease: fenced out, cannot flip SENT back
      releaseA.resolve();
      await passA;
      const afterA = (await ctx.prisma.$queryRawUnsafe(`SELECT status, attempts FROM "OutboxEvent" WHERE id=$1`, id)) as Array<Record<string, unknown>>;
      expect(afterA[0].status).toBe('SENT');
      expect(Number(afterA[0].attempts)).toBe(2);
    } finally { await ctx.drop(); }
  });
});


describe('T2: overlapping ticks in one process', () => {
  it('the guard skips a tick while the previous processBatch is pending; the claim-only variant also has zero duplicates', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    const clients: PrismaService[] = [ctx.prisma];
    try {
      await seedRows(ctx.prisma, 6);
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '60000';
      process.env.OUTBOX_HANDLER_TIMEOUT_MS = '30000';
      const svc = new OutboxService(clientFor(ctx.url, clients));
      const counts = new Map<string, number>();
      let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
      let started = 0; const firstStarted = deferred();
      svc.register('test.event', async (e: { id: string }) => { counts.set(e.id, (counts.get(e.id) ?? 0) + 1); started++; if (started === 1) firstStarted.resolve(); await gate; });
      const spy = jest.spyOn(svc, 'processBatch');
      const p1 = svc.runScheduledTick();
      await firstStarted.promise; // the first tick has claimed a batch and is inside the handler (still pending on the gate)
      expect(started).toBeGreaterThan(0);
      const p2 = svc.runScheduledTick(); // overlapping tick while p1 is pending
      await p2; // returns immediately: the guard skipped it
      expect(spy).toHaveBeenCalledTimes(1);
      release();
      await p1;
      expect(started).toBe(6);
      expect(counts.size).toBe(6);
      expect([...counts.values()].every((n) => n === 1)).toBe(true);

      // claim-only variant: two instances call processBatch concurrently on the same 6 rows -> zero duplicates
      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET status='PENDING', attempts=0, "sentAt"=NULL, "nextAttemptAt"=now() - interval '1 minute', "claimedBy"=NULL, "claimToken"=NULL, "leaseExpiresAt"=NULL`);
      const a = new OutboxService(clientFor(ctx.url, clients));
      const b = new OutboxService(clientFor(ctx.url, clients));
      const seen = new Map<string, number>();
      const fast = async (e: { id: string }) => { seen.set(e.id, (seen.get(e.id) ?? 0) + 1); await sleep(20); };
      a.register('test.event', fast); b.register('test.event', fast);
      await Promise.all([a.processBatch(25), b.processBatch(25)]);
      expect(seen.size).toBe(6);
      expect([...seen.values()].every((n) => n === 1)).toBe(true);
    } finally { await ctx.drop(); }
  });
});

describe('T4: crash after the handler, before SENT', () => {
  it('redelivers once; registerOnce keeps the effect count at 1 (second delivery is DUPLICATE); a port idempotency key replays instead of applying twice', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    const clients: PrismaService[] = [ctx.prisma];
    try {
      await seedRows(ctx.prisma, 1, { type: 'test.once' });
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '60000';
      const svc = new OutboxService(clientFor(ctx.url, clients));
      let effects = 0;
      svc.registerOnce('test.once', 'unit-consumer', async () => { effects++; });
      expect((await svc.processBatch(10)).sent).toBe(1);
      expect(effects).toBe(1);
      // simulate a crash AFTER the handler/effect committed, BEFORE the outbox row was marked SENT
      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET status='PENDING', "sentAt"=NULL, "claimedBy"=NULL, "claimToken"=NULL, "leaseExpiresAt"=NULL, "nextAttemptAt"=now() - interval '1 minute' WHERE id='ob-0000'`);
      expect((await svc.processBatch(10)).sent).toBe(1);
      expect(effects).toBe(1); // the second delivery was DUPLICATE: skipped, effect not re-applied
      const inbox = (await ctx.prisma.$queryRawUnsafe(`SELECT status FROM "InboxEvent" WHERE consumer='unit-consumer' AND "eventId"='ob-0000'`)) as Array<Record<string, unknown>>;
      expect(inbox).toHaveLength(1);
      expect(inbox[0].status).toBe('PROCESSED');
      expect((await svc.stats()).relay.deduped).toBe(1);

      // a handler that passes the stable key to its port: the second call replays the stored answer
      await seedRows(ctx.prisma, 1, { i: 1, type: 'test.port' });
      const port = new OutboxService(clientFor(ctx.url, clients));
      const portStore = new Map<string, unknown>();
      const keys: Array<string | undefined> = [];
      let handlerCalls = 0;
      port.register('test.port', async (e) => {
        handlerCalls++; keys.push(e.idempotencyKey);
        const k = e.idempotencyKey!;
        if (!portStore.has(k)) portStore.set(k, { applied: 1 });
        await sleep(1);
      });
      expect((await port.processBatch(10)).sent).toBe(1);
      expect(portStore.size).toBe(1);
      expect(keys).toEqual(['outbox:ob-0001']);
      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET status='PENDING', "sentAt"=NULL, "claimedBy"=NULL, "claimToken"=NULL, "leaseExpiresAt"=NULL, "nextAttemptAt"=now() - interval '1 minute' WHERE id='ob-0001'`);
      expect((await port.processBatch(10)).sent).toBe(1);
      expect(handlerCalls).toBe(2);
      expect(keys).toEqual(['outbox:ob-0001', 'outbox:ob-0001']); // the SAME stable key on the redelivery
      expect(portStore.size).toBe(1); // the port applied the effect once
    } finally { await ctx.drop(); }
  });
});

describe('T5: fencing', () => {
  it('A stalls past the lease, B delivers and marks SENT; A then fails: its update touches 0 rows, the row stays SENT, lease lost is counted', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    const clients: PrismaService[] = [ctx.prisma];
    try {
      await seedRows(ctx.prisma, 1);
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '60000';
      const a = new OutboxService(clientFor(ctx.url, clients));
      const b = new OutboxService(clientFor(ctx.url, clients));
      const started = deferred(); const failA = deferred();
      a.register('test.event', async () => { started.resolve(); await failA.promise; throw new Error('A failed after losing the lease'); });
      let deliveredByB = 0;
      b.register('test.event', async () => { deliveredByB++; });
      const passA = a.processBatch(10);
      await started.promise;
      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET "leaseExpiresAt"=now() - interval '1 second' WHERE id='ob-0000'`);
      const rb = await b.processBatch(10);
      expect(rb.sent).toBe(1);
      expect(deliveredByB).toBe(1);
      expect((await readRow(ctx.prisma, 'ob-0000')).status).toBe('SENT');
      const lostBefore = (await a.stats()).relay.leaseLost;
      failA.resolve();
      const ra = await passA;
      expect(ra.processed).toBe(1);
      const row = await readRow(ctx.prisma, 'ob-0000');
      expect(row.status).toBe('SENT'); // A's stale failure did NOT overwrite SENT
      expect(Number(row.attempts)).toBe(2);
      expect((await a.stats()).relay.leaseLost).toBe(lostBefore + 1);
      expect(warnOf().join('\n')).toContain('outbox lease lost');
    } finally { await ctx.drop(); }
  });
});

describe('T6: heartbeat (handler longer than the lease)', () => {
  it('row stays unclaimable by B for the whole run, lease is extended, no duplicate', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    const clients: PrismaService[] = [ctx.prisma];
    try {
      await seedRows(ctx.prisma, 1);
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '400';
      process.env.OUTBOX_HANDLER_TIMEOUT_MS = '10000';
      const a = new OutboxService(clientFor(ctx.url, clients));
      const b = new OutboxService(clientFor(ctx.url, clients));
      let aCalls = 0, bHits = 0;
      const startedA = deferred(); const releaseA = deferred();
      a.register('test.event', async () => { aCalls++; startedA.resolve(); await releaseA.promise; }); // handler outlives the lease
      b.register('test.event', async () => { bHits++; });
      const passA = a.processBatch(10);
      await startedA.promise;
      const first = await readRow(ctx.prisma, 'ob-0000');
      const exp0 = new Date(first.leaseExpiresAt).getTime();
      expect(exp0).toBeGreaterThan(Date.now() - 50);
      // wait until the ORIGINAL lease moment has passed while the handler is still running
      let renewedExp = exp0;
      for (let i = 0; i < 80; i++) {
        await sleep(40);
        const r = await readRow(ctx.prisma, 'ob-0000');
        renewedExp = new Date(r.leaseExpiresAt).getTime();
        if (Date.now() > exp0 + 50 && renewedExp > exp0) break;
      }
      expect(Date.now()).toBeGreaterThan(exp0); // the handler has outlived the lease it was claimed with
      expect(renewedExp).toBeGreaterThan(exp0); // the heartbeat extended it
      expect(renewedExp).toBeGreaterThan(Date.now() - 50);
      const rb = await b.processBatch(10); // B looks while A is still inside the handler
      expect(rb.processed).toBe(0);
      expect(bHits).toBe(0);
      releaseA.resolve();
      const ra = await passA;
      expect(ra.sent).toBe(1);
      expect(aCalls).toBe(1);
      expect(bHits).toBe(0);
      const row = await readRow(ctx.prisma, 'ob-0000');
      expect(row.status).toBe('SENT');
      expect(Number(row.attempts)).toBe(1);
    } finally { await ctx.drop(); }
  });
});

describe('T7: poison row that kills the process on every claim', () => {
  it('attempts rises at claim and the row reaches DEAD at the attempt cap without a successful completion', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    const clients: PrismaService[] = [ctx.prisma];
    const hung: Array<{ release: () => void; run: Promise<unknown> }> = [];
    try {
      await seedRows(ctx.prisma, 1);
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '60000';
      process.env.OUTBOX_HANDLER_TIMEOUT_MS = '30000';
      process.env.OUTBOX_MAX_ATTEMPTS = '8';
      const seen: number[] = [];
      for (let round = 1; round <= 8; round++) {
        const svc = new OutboxService(clientFor(ctx.url, clients));
        const started = deferred(); const never = deferred();
        svc.register('test.event', async () => { started.resolve(); await never.promise; }); // "process dies" inside the handler
        hung.push({ release: never.resolve, run: svc.processBatch(10) });
        await started.promise;
        const row = await readRow(ctx.prisma, 'ob-0000');
        expect(Number(row.attempts)).toBe(round); // increments AT CLAIM, before the handler returns
        expect(row.status).toBe('PENDING');
        seen.push(Number(row.attempts));
        // the crashed process never completes and never renews: its lease simply expires
        await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET "leaseExpiresAt"=now() - interval '1 second' WHERE id='ob-0000'`);
      }
      expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
      const next = new OutboxService(clientFor(ctx.url, clients));
      let deliveredAfterDead = 0;
      next.register('test.event', async () => { deliveredAfterDead++; });
      const sweep = await next.processBatch(10);
      expect(sweep.processed).toBe(0);
      expect(sweep.dead).toBe(1);
      const row = await readRow(ctx.prisma, 'ob-0000');
      expect(row.status).toBe('DEAD');
      expect(Number(row.attempts)).toBe(8);
      expect(deliveredAfterDead).toBe(0);
      expect(await next.processBatch(10)).toEqual({ processed: 0, sent: 0, failed: 0, dead: 0 });
    } finally {
      // The 8 "dead" relays above hold a hung handler plus a lease heartbeat; with the 30 s handler timeout they would fire AFTER this suite (and the database) are gone and
      // crash a later suite in the same jest run ("require after the Jest environment has been torn down"). Release them while the database exists and wait for them.
      for (const h of hung) h.release();
      await Promise.allSettled(hung.map((h) => h.run));
      await ctx.drop();
    }
  });
});

describe('T8: facade unchanged in both modes', () => {
  it('enqueue dedupeKey dedupes (P2002 -> null), replay clears the lease and delivers through the claim, list/stats keep their shapes', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    try {
      for (const mode of ['off', 'lease'] as const) {
        process.env.OUTBOX_CLAIM_MODE = mode;
        process.env.OUTBOX_LEASE_MS = '60000';
        const svc = new OutboxService(ctx.prisma);
        const first = await svc.enqueue(ctx.prisma, { type: 'facade.event', aggregateType: 'F', aggregateId: 'a1', payload: { x: 1 }, dedupeKey: `k-${mode}` });
        expect(first).toBeTruthy();
        expect(await svc.enqueue(ctx.prisma, { type: 'facade.event', aggregateType: 'F', aggregateId: 'a1', payload: { x: 1 }, dedupeKey: `k-${mode}` })).toBeNull();
        const listed = await svc.list({ take: 10 });
        expect(Array.isArray(listed)).toBe(true);
        expect(listed.some((r) => r.id === first!.id)).toBe(true);
        const s = await svc.stats();
        expect(s).toEqual(expect.objectContaining({ pending: expect.any(Number), failed: expect.any(Number), dead: expect.any(Number), lagMs: expect.any(Number), lagAlert: expect.any(Boolean) }));
        for (const k of ['enabled', 'ownerId', 'lastTickAt', 'lastClaimAt', 'leasedNow']) expect(s.relay).toHaveProperty(k);

        // replay: a DEAD row with a ghost lease (future expiry, other token) is reset, re-claimed and delivered; a second due row is untouched
        const rid = `replay-${mode}`;
        await ctx.prisma.$executeRawUnsafe(
          `INSERT INTO "OutboxEvent" (id,type,"aggregateType","aggregateId",target,payload,status,attempts,"nextAttemptAt","claimedBy","claimToken","leaseExpiresAt")
           VALUES ($1,'facade.replay','F','a2','INTERNAL','{}'::jsonb,'DEAD',8, now() + interval '1 hour','ghost','tok-ghost', now() + interval '1 hour')`, rid);
        await seedRows(ctx.prisma, 1, { i: 900 + (mode === 'off' ? 0 : 10), type: 'facade.replay' });
        const delivered: string[] = [];
        svc.register('facade.replay', async (e) => { delivered.push(e.id); });
        const rr = await svc.replay(rid);
        expect(rr.ok).toBe(true);
        expect(rr.status).toBe('SENT');
        expect(delivered).toEqual([rid]);
        const row = await readRow(ctx.prisma, rid);
        expect(row.status).toBe('SENT');
        expect(row.lastError).toBeNull();
        if (mode === 'lease') { // the lease columns are cleared by the reset + claim + fenced completion; off ignores them as before
          expect(row.claimedBy).toBeNull();
          expect(row.claimToken).toBeNull();
          expect(row.leaseExpiresAt).toBeNull();
        }
        const otherId = `ob-${String(900 + (mode === 'off' ? 0 : 10)).padStart(4, '0')}`;
        if (mode === 'lease') expect((await readRow(ctx.prisma, otherId)).status).toBe('PENDING'); // replay claimed only its own row
        expect(await svc.replay('missing-row-id')).toEqual({ ok: false });
      }
    } finally { await ctx.drop(); }
  });
});

describe('T10: fairness by target', () => {
  it('target X has 500 slow failing rows and target Y has 5: all Y rows are delivered in the first claim cycle', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    try {
      await seedRows(ctx.prisma, 500, { type: 'slow.fail', target: 'PRODUCT:X', i: 0 });
      await seedRows(ctx.prisma, 5, { type: 'fast.ok', target: 'PRODUCT:Y', i: 500 });
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '60000';
      process.env.OUTBOX_HANDLER_TIMEOUT_MS = '30000';
      const svc = new OutboxService(ctx.prisma);
      const deliveredY: string[] = [];
      let xAttempts = 0;
      svc.register('slow.fail', async () => { xAttempts++; await sleep(15); throw new Error('target X is down'); });
      svc.register('fast.ok', async (e) => { deliveredY.push(e.id); });
      const r = await svc.processBatch(10);
      expect(deliveredY).toHaveLength(5);
      expect(deliveredY.map((id) => id).sort()).toEqual(['ob-0500', 'ob-0501', 'ob-0502', 'ob-0503', 'ob-0504']);
      expect(r.processed).toBe(10);
      expect(r.sent).toBe(5);
      expect(r.failed).toBe(5);
      expect(xAttempts).toBe(5); // the batch took at most ceil(limit / activeTargets) = 5 rows of the noisy target, not all 10
    } finally { await ctx.drop(); }
  });
});

describe('T11: old schema (lease columns absent)', () => {
  it('off works; lease fails fast with a clear error and refuses the relay; auto falls back with a warning', async () => {
    const ctx = await makeDb({ leaseColumns: false });
    try {
      await seedRows(ctx.prisma, 3, { type: 'legacy.event' });
      // off (default): unchanged path works
      const off = new OutboxService(ctx.prisma);
      let offDelivered = 0;
      off.register('legacy.event', async () => { offDelivered++; });
      expect((await off.processBatch(10)).sent).toBe(3);
      expect(offDelivered).toBe(3);

      await ctx.prisma.$executeRawUnsafe(`UPDATE "OutboxEvent" SET status='PENDING', attempts=0, "sentAt"=NULL, "nextAttemptAt"=now() - interval '1 minute'`);
      // lease: clear error, no handler effect, relay refused with readiness false
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      const lease = new OutboxService(ctx.prisma);
      let leaseDelivered = 0;
      lease.register('legacy.event', async () => { leaseDelivered++; });
      await expect(lease.processBatch(10)).rejects.toThrow(/claimedBy, claimToken, leaseExpiresAt/);
      expect(leaseDelivered).toBe(0);
      await lease.onModuleInit();
      const ls = await lease.stats();
      expect(ls.relay.enabled).toBe(false);
      expect(ls.relay.ready).toBe(false);
      expect(ls.relay.degraded).toBe(true);
      expect(ls.relay.reason).toMatch(/claimedBy, claimToken, leaseExpiresAt/);
      expect((lease as unknown as { timer?: unknown }).timer).toBeUndefined();
      lease.onModuleDestroy();

      // auto: warning + fallback to off, rows still delivered
      process.env.OUTBOX_CLAIM_MODE = 'auto';
      const auto = new OutboxService(ctx.prisma);
      let autoDelivered = 0;
      auto.register('legacy.event', async () => { autoDelivered++; });
      await auto.onModuleInit();
      expect((await auto.processBatch(10)).sent).toBe(3);
      expect(autoDelivered).toBe(3);
      expect(warnOf().join('\n')).toContain('OUTBOX_CLAIM_MODE=auto');
      const as = await auto.stats();
      expect(as.relay.effectiveMode).toBe('off');
      expect(as.relay.enabled).toBe(true);
      auto.onModuleDestroy();
    } finally { await ctx.drop(); }
  });
});

describe('T12: SPLIT mode xdb, one DB:PROVIDER row with both loops active', () => {
  it('exactly one dispatch in total: the monolith relay excludes DB: rows and the xdb pass claims them', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    try {
      await seedRows(ctx.prisma, 1, { i: 0, type: 'xdb.test', target: 'DB:PROVIDER' });
      await seedRows(ctx.prisma, 1, { i: 1, type: 'normal.event', target: 'INTERNAL' });
      process.env.OUTBOX_CLAIM_MODE = 'lease';
      process.env.OUTBOX_LEASE_MS = '60000';
      process.env.OUTBOX_HANDLER_TIMEOUT_MS = '30000';
      process.env.DATA_SPLIT_ENABLED = 'true';
      process.env.DATABASE_URL_MARKETPLACE = 'postgresql://u:p@marketplace-host/m';
      process.env.DATABASE_URL_PROVIDER = 'postgresql://u:p@provider-host/p';
      process.env.DATABASE_URL_PLATFORM = 'postgresql://u:p@platform-host/l';
      const svc = new OutboxService(ctx.prisma);
      let xdbDispatchOnMonolith = 0, normalDispatch = 0, xdbPass = 0;
      svc.register('xdb.test', async () => { xdbDispatchOnMonolith++; }); // subscribe() registers the xdb dispatcher on the monolith relay too
      svc.register('normal.event', async () => { normalDispatch++; });
      const xdbResult = await processXdbOutbox(ctx.prisma as never, async (row) => { xdbPass++; expect(row.id).toBe('ob-0000'); }, 10);
      const monolithResult = await svc.processBatch(10);
      expect(xdbPass).toBe(1);
      expect(xdbDispatchOnMonolith).toBe(0);
      expect(normalDispatch).toBe(1);
      expect(xdbResult.sent).toBe(1);
      expect(monolithResult.sent).toBe(1);
      expect(xdbPass + xdbDispatchOnMonolith).toBe(1); // exactly one dispatch in total
      const xrow = await readRow(ctx.prisma, 'ob-0000');
      expect(xrow.status).toBe('SENT');
      expect(xrow.claimedBy).toBeNull();
    } finally { await ctx.drop(); }
  });
});

describe('T14: JobLeader lease on KvState', () => {
  it('one runner at a time; renewal keeps leadership past TTL; graceful release is immediate; a killed leader is taken over after TTL', async () => {
    const ctx = await makeDb({ leaseColumns: true });
    const clients: PrismaService[] = [ctx.prisma];
    try {
      const leaderOf = (p: PrismaService, opts?: { owner?: string; renew?: boolean }) => new JobLeader(p as unknown as JobLeaderClient, opts);
      const a = leaderOf(clientFor(ctx.url, clients));
      const b = leaderOf(clientFor(ctx.url, clients));

      // concurrent start: exactly one runs
      const [x, y] = await Promise.all([
        a.runExclusive('race.job', 500, async () => { await sleep(50); return 'x'; }),
        b.runExclusive('race.job', 500, async () => { await sleep(50); return 'y'; }),
      ]);
      expect([x.ran, y.ran].filter(Boolean)).toHaveLength(1);

      // A holds the lease while its job runs; B is refused
      let runsA = 0, runsB = 0;
      const gateA = deferred(); const startedA = deferred();
      const passA = a.runExclusive('nightly.job', 400, async () => { startedA.resolve(); runsA++; await gateA.promise; return 'A'; });
      await startedA.promise;
      const whileHeld = await b.runExclusive('nightly.job', 400, async () => { runsB++; return 'B'; });
      expect(whileHeld.ran).toBe(false);
      expect(runsB).toBe(0);
      // renewal keeps A leader past the original 400 ms TTL: wait until the stored expiry moved and the original moment passed
      const leaseOf = async () => ((await ctx.prisma.kvState.findUnique({ where: { key: 'joblease:nightly.job' } }))?.value as { exp?: number } | undefined)?.exp ?? 0;
      const exp0 = await leaseOf();
      let expNow = exp0;
      for (let i = 0; i < 100; i++) {
        await sleep(40);
        expNow = await leaseOf();
        if (Date.now() > exp0 + 30 && expNow > exp0) break;
      }
      expect(Date.now()).toBeGreaterThan(exp0); // the job outlived the lease it started with
      expect(expNow).toBeGreaterThan(exp0); // and the heartbeat moved it
      const afterTtl = await b.runExclusive('nightly.job', 400, async () => { runsB++; return 'B'; });
      expect(afterTtl.ran).toBe(false);
      gateA.resolve();
      expect(await passA).toEqual({ ran: true, result: 'A' });
      expect(runsA).toBe(1);
      // graceful release is immediate: B leads at once
      const bNow = await b.runExclusive('nightly.job', 400, async () => { runsB++; return 'B'; });
      expect(bNow.ran).toBe(true);
      expect(runsB).toBe(1);

      // killed leader: lease row left behind, no renewal -> taken over after TTL
      const dead = leaderOf(ctx.prisma, { owner: 'dead-process', renew: false });
      const startedDead = deferred();
      void dead.runExclusive('killed.job', 250, async () => { startedDead.resolve(); await new Promise<void>(() => undefined); });
      await startedDead.promise;
      // wait for the dead leader's TTL to pass (the stored exp is behind the wall clock), without renewing anything
      const deadExp = (((await ctx.prisma.kvState.findUnique({ where: { key: 'joblease:killed.job' } }))?.value as { exp?: number } | undefined)?.exp ?? 0);
      let early: { ran: boolean } | undefined;
      if (Date.now() < deadExp) early = await a.runExclusive('killed.job', 250, async () => 'early');
      expect(early?.ran ?? false).toBe(false); // still inside the dead leader's TTL
      for (let i = 0; i < 100 && Date.now() <= deadExp + 30; i++) await sleep(20);
      expect(Date.now()).toBeGreaterThan(deadExp);
      const takeover = await a.runExclusive('killed.job', 250, async () => 'takeover');
      expect(takeover).toEqual({ ran: true, result: 'takeover' });
    } finally { await ctx.drop(); }
  });
});
