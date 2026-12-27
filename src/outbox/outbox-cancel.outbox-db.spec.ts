/**
 * P12-02-6: `OutboxCancelledError` on a REAL PostgreSQL OutboxEvent, both relay modes (claim mode off and lease).
 * A cancel is a completion, not a failed attempt: status DEAD, lastError = the reason, attempts 0 (the lease claim's increment is handed
 * back), zero backoff. Private database per suite on OUTBOX_TEST_ADMIN_URL, dropped afterwards. Run: npm run test:outbox-db
 */
import { Client } from 'pg';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from './outbox.service';
import { OutboxCancelledError } from './outbox-retry-policy';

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
const TYPE = 'comms.inbound_relay';

async function adminQuery(url: string, sql: string) { const c = new Client({ connectionString: url }); await c.connect(); try { await c.query(sql); } finally { await c.end(); } }
async function makeDb() {
  const name = `outbox_cancel_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  await adminQuery(ADMIN_URL, `CREATE DATABASE "${name}"`);
  const u = new URL(ADMIN_URL); u.pathname = `/${name}`; const url = u.toString();
  await adminQuery(url, DDL);
  const clients: PrismaService[] = [];
  const mk = () => { const saved = process.env.DATABASE_URL; process.env.DATABASE_URL = url; try { const p = new PrismaService(); clients.push(p); return p; } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; } };
  // two clients: the service uses `mk()`; the second reads the row independently of the service's pool
  return { mk, drop: async () => { for (const p of clients) await p.$disconnect().catch(() => undefined); await adminQuery(ADMIN_URL, `DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`); } };
}
const withEnv = <T>(env: Record<string, string>, f: () => T): T => {
  const saved: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(env)) { saved[k] = process.env[k]; process.env[k] = v; }
  try { return f(); } finally { for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } }
};

describe('P12-02-6 OutboxCancelledError on real PostgreSQL', () => {
  it.each(['off', 'lease'])('relay mode %s: DEAD ROUTER_CLAIMED, attempts 0, zero backoff; payload scrubbed by the handler stays scrubbed', async (mode) => {
    const ctx = await makeDb();
    try {
      const svc = withEnv({ OUTBOX_CLAIM_MODE: mode, OUTBOX_JITTER: 'off' }, () => new OutboxService(ctx.mk()));
      const reader = ctx.mk();
      await reader.$executeRawUnsafe(`INSERT INTO "OutboxEvent" (id, type, "aggregateType", "aggregateId", payload, "nextAttemptAt", "createdAt") VALUES ('c1', '${TYPE}', 'MessageLog', 'ml1', '{"held":true}'::jsonb, now() AT TIME ZONE 'UTC', now() AT TIME ZONE 'UTC')`);
      svc.register(TYPE, async (ev) => {
        // the real handler scrubs its payload before it reports the cancel (same update as InboundRelayService.cancel)
        await reader.outboxEvent.updateMany({ where: { id: ev.id }, data: { payload: { product: 'marketplace', eventId: 'inbound:wamid.1', type: 'MessagingInboundReceived', held: false, scrubbed: true } as never } });
        throw new OutboxCancelledError('ROUTER_CLAIMED');
      });
      const before = Date.now();
      const r = await svc.processBatch();
      expect(r).toMatchObject({ processed: 1, sent: 0, failed: 0, dead: 1 });
      const row = (await reader.$queryRawUnsafe(`SELECT * FROM "OutboxEvent" WHERE id = 'c1'`)) as any[];
      expect(row[0]).toMatchObject({ status: 'DEAD', lastError: 'ROUTER_CLAIMED', attempts: 0, payload: { scrubbed: true } });
      expect(row[0].claimedBy).toBeNull();
      expect(row[0].claimToken).toBeNull();
      expect(row[0].leaseExpiresAt).toBeNull();
      expect(Math.abs(new Date(row[0].nextAttemptAt).getTime() - before)).toBeLessThan(10_000); // no backoff
    } finally { await ctx.drop(); }
  });
});
