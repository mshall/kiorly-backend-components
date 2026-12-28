/**
 * Q-086 real-DB local-vs-remote parity for dashboardRead (design activation precondition; acceptance of Q-086):
 * the queries of the 10 dashboardRead call sites run through local Prisma (OwnerDashboardReads LOCAL) and through the
 * wire boundary (encodeWire -> JSON wire() round-trip -> the real OwnerPortHandlers registered dashboardRead handler on a
 * scratch PostgreSQL database -> decodeWire, and the full OwnerDashboardReads REMOTE client path whose remote.call mirrors
 * HttpPortTransport JSON serialization + OwnerPortRemote decodeWire). Results must be deep-equal with real Date instances.
 *
 * Runs in the existing `outbox-db` Jest project (CI job `outbox-db`) with zero workflow/script edits. Each run creates and
 * drops its own private database on OUTBOX_TEST_ADMIN_URL (default localhost Postgres cluster, same convention as other
 * outbox-db specs). Minimal DDL holds only the columns the dashboard queries read.
 */
import 'reflect-metadata';
import { Client } from 'pg';
import type { ModuleRef } from '@nestjs/core';
import { OwnerDashboardReads } from '../ops/owner-dashboard-reads';
import { DASHBOARD_READ_OP, DASHBOARD_READ_PORT } from '../common/ports/dashboard-read-port';
import { OwnerPortHandlers } from './owner-port-handlers';
import { PortRegistry } from './port-registry';
import { decodeWire, encodeWire } from './port-wire-codec';
import { wire, type PortCallContext, type PortHandler, type PortName } from './port-contract';
import { PrismaService } from '../prisma/prisma.service';

const ADMIN_URL = process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@localhost:5433/postgres';

const DDL = `
CREATE TABLE "Communication" (
  "id" TEXT NOT NULL,
  "product" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "Communication_pkey" PRIMARY KEY ("id")
);
CREATE TABLE "InboundEventInbox" (
  "id" TEXT NOT NULL,
  "orgId" TEXT NOT NULL,
  "state" TEXT NOT NULL,
  "createdAt" TIMESTAMP(3) NOT NULL,
  "updatedAt" TIMESTAMP(3) NOT NULL,
  CONSTRAINT "InboundEventInbox_pkey" PRIMARY KEY ("id")
);
`;

const DAY = 86_400_000;
const HOUR = 3_600_000;
const CTX = {} as PortCallContext;
/** Naive UTC wall string for TIMESTAMP(3) (matches Prisma's UTC convention regardless of DB session TimeZone). */
const utcNaive = (d: Date) => d.toISOString().replace('T', ' ').replace('Z', '');

type CountRow = { orgId: string; _count: { _all: number } };
type FirstRow = { orgId: string; _min: { createdAt: Date | null } };

/** SQL GROUP BY without orderBy has no guaranteed row order; compare sets canonically sorted by orgId. */
function canonical(kind: string, value: unknown): unknown {
  if (kind === 'inboundCountByOrg') return [...(value as CountRow[])].sort((a, b) => a.orgId.localeCompare(b.orgId));
  if (kind === 'inboundFirstAtByOrg') return [...(value as FirstRow[])].sort((a, b) => a.orgId.localeCompare(b.orgId));
  return value;
}

async function adminQuery(sql: string) {
  const c = new Client({ connectionString: ADMIN_URL });
  await c.connect();
  try { await c.query(sql); } finally { await c.end(); }
}

function clientFor(url: string): PrismaService {
  const saved = process.env.DATABASE_URL;
  process.env.DATABASE_URL = url;
  try { return new PrismaService(); } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
}

describe('Q-086 dashboardRead real-DB local vs remote parity (10 call sites, 11 query shapes)', () => {
  const dbName = `dash_parity_test_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  let dbUrl = '';
  let prisma: PrismaService;
  let handler: PortHandler;
  const base = Date.now() - 3_600_000; // fixed anchor: newest rows at base are >1h old and <24h old relative to real now
  const orgIds = ['org-a', 'org-b', 'org-c'];

  const TEN_CALL_SITE_QUERIES: Array<{ site: string; q: Record<string, unknown> }> = [
    // Site 1: internal-dashboards.service.ts (brand ternary: both branches of the one call site)
    { site: 'internal-dashboards:sla b=kiorly branch', q: { kind: 'communicationFailedCount', productStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: new Date(base - 6 * HOUR) } },
    { site: 'internal-dashboards:sla non-kiorly branch', q: { kind: 'communicationFailedCount', productNotStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: new Date(base - 6 * HOUR) } },
    // Site 2: internal-dashboards.service.ts:479
    { site: 'internal-dashboards:queues line 479', q: { kind: 'communicationFailedCount', productNotStartsWith: 'kiorly', states: ['FAILED', 'EXPIRED'], createdAtAfter: new Date(base - 3.5 * HOUR) } },
    // Sites 3-5: control-center-customer-success.service.ts first group (418, 421, 424)
    { site: 'customer-success:first inboundCount PROCESSED since', q: { kind: 'inboundCountByOrg', orgIds: [...orgIds], states: ['PROCESSED'], since: new Date(base - 5 * HOUR) } },
    { site: 'customer-success:first inboundCount FAILED DEAD since', q: { kind: 'inboundCountByOrg', orgIds: [...orgIds], states: ['FAILED', 'DEAD'], since: new Date(base - 5 * HOUR) } },
    { site: 'customer-success:first inboundFirstAt PROCESSED', q: { kind: 'inboundFirstAtByOrg', orgIds: [...orgIds], state: 'PROCESSED' } },
    // Site 6: customer-success:1034
    { site: 'customer-success:integration inboundLatestUpdatedAt', q: { kind: 'inboundLatestUpdatedAt' } },
    // Sites 7-9: customer-success second group (1255, 1258, 1261)
    { site: 'customer-success:second inboundCount PROCESSED since', q: { kind: 'inboundCountByOrg', orgIds: [...orgIds], states: ['PROCESSED'], since: new Date(base - 2 * HOUR) } },
    { site: 'customer-success:second inboundCount FAILED DEAD since', q: { kind: 'inboundCountByOrg', orgIds: [...orgIds], states: ['FAILED', 'DEAD'], since: new Date(base - 2 * HOUR) } },
    { site: 'customer-success:second inboundFirstAt PROCESSED', q: { kind: 'inboundFirstAtByOrg', orgIds: [...orgIds], state: 'PROCESSED' } },
    // Site 10: executive-dashboard.service.ts:813
    { site: 'executive-dashboard:integrationHealthDead inboundFailedCount', q: { kind: 'inboundFailedCount', states: ['FAILED', 'DEAD'] } },
  ];

  beforeAll(async () => {
    await adminQuery(`CREATE DATABASE "${dbName}"`);
    const u = new URL(ADMIN_URL);
    u.pathname = `/${dbName}`;
    dbUrl = u.toString();
    const c = new Client({ connectionString: dbUrl });
    await c.connect();
    try { await c.query(DDL); } finally { await c.end(); }

    prisma = clientFor(dbUrl);
    await prisma.$connect();

    // Seed with parameterized raw SQL so only the query columns of the minimal DDL are populated.
    const seedClient = new Client({ connectionString: dbUrl });
    await seedClient.connect();
    try {
      const commRows: Array<[string, string, string, Date]> = [
        ['cm-1', 'kiorly-clinic', 'FAILED', new Date(base - 2 * HOUR)],
        ['cm-2', 'kiorly-lab', 'EXPIRED', new Date(base - 5 * HOUR)],
        ['cm-3', 'kiorly-clinic', 'SENT', new Date(base - 2 * HOUR)],
        ['cm-4', 'kiorly-clinic', 'FAILED', new Date(base - 4 * DAY)],
        ['cm-5', 'pharmacy-app', 'FAILED', new Date(base - 3 * HOUR)],
        ['cm-6', 'pharmacy-app', 'EXPIRED', new Date(base - 5.5 * HOUR)],
        ['cm-7', 'pharmacy-app', 'DELIVERED', new Date(base - 3 * HOUR)],
      ];
      for (const r of commRows) await seedClient.query('INSERT INTO "Communication" ("id", "product", "state", "createdAt") VALUES ($1, $2, $3, $4::timestamp)', [r[0], r[1], r[2], utcNaive(r[3])]);

      const inboxRows: Array<[string, string, string, Date, Date]> = [
        ['in-1', 'org-a', 'PROCESSED', new Date(base - 4 * HOUR), new Date(base - 30 * 60_000)],
        ['in-2', 'org-a', 'PROCESSED', new Date(base - 1 * HOUR), new Date(base - 20 * 60_000)],
        ['in-3', 'org-a', 'FAILED', new Date(base - 2 * HOUR), new Date(base - 10 * 60_000)],
        ['in-4', 'org-a', 'DEAD', new Date(base - 9 * DAY), new Date(base - 5 * HOUR)],
        ['in-5', 'org-b', 'PROCESSED', new Date(base - 3 * HOUR), new Date(base - 2 * HOUR)],
        ['in-6', 'org-b', 'FAILED', new Date(base - 40 * 60_000), new Date(base - 60_000)],
        ['in-7', 'org-c', 'RECEIVED', new Date(base - 1 * HOUR), new Date(base - 15 * 60_000)],
      ];
      for (const r of inboxRows) await seedClient.query('INSERT INTO "InboundEventInbox" ("id", "orgId", "state", "createdAt", "updatedAt") VALUES ($1, $2, $3, $4::timestamp, $5::timestamp)', [r[0], r[1], r[2], utcNaive(r[3]), utcNaive(r[4])]);
    } finally { await seedClient.end(); }

    // Register the REAL owner handler on a real PortRegistry, requiring only the PLATFORM SERVE flag during registration.
    const serveKey = 'SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE';
    const savedServe = process.env[serveKey];
    process.env[serveKey] = 'true';
    try {
      const registry = new PortRegistry();
      const moduleRef = {
        get: (token: unknown) => {
          if (token === PrismaService) return prisma;
          throw new Error('unexpected moduleRef.get token in parity test');
        },
      } as unknown as ModuleRef;
      new OwnerPortHandlers(registry, moduleRef).onModuleInit();
      handler = registry.get(DASHBOARD_READ_PORT as PortName, DASHBOARD_READ_OP);
    } finally {
      if (savedServe === undefined) delete process.env[serveKey]; else process.env[serveKey] = savedServe;
    }
  }, 120_000);

  afterAll(async () => {
    if (prisma) await prisma.$disconnect().catch(() => undefined);
    await adminQuery(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
  }, 120_000);

  it('all 10 call sites (11 query shapes) return non-trivial equal results across LOCAL, direct wire(encodeWire(q)) owner call, and REMOTE client', async () => {
    expect(TEN_CALL_SITE_QUERIES.length).toBe(11);

    const localClient = new OwnerDashboardReads({ prisma, env: {} });
    // Mirrors HttpPortTransport JSON round-trip of the input + OwnerPortRemote.call decodeWire(response).
    const transportRemote = {
      call: async (port: PortName, op: string, input: unknown) => {
        expect(port).toBe(DASHBOARD_READ_PORT);
        expect(op).toBe(DASHBOARD_READ_OP);
        const onWire = wire(input); // JSON round-trip: an unencoded Date would flatten here and fail on the owner
        const ownerAnswer = await handler(onWire, CTX);
        return decodeWire(ownerAnswer);
      },
    };
    const remoteClient = new OwnerDashboardReads({
      prisma, // supplied but MUST NEVER be touched in REMOTE mode
      env: { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' },
      remote: transportRemote,
    });

    for (const { site, q } of TEN_CALL_SITE_QUERIES) {
      const kind = String(q.kind);
      const local = await localClient.run(q);
      const directOwnerWire = decodeWire(await handler(wire(encodeWire(q)), CTX));
      const remote = await remoteClient.run(q);

      // Deep equality incl. Date instances (Jest toEqual compares Date timestamps by value)
      try {
        expect(canonical(kind, directOwnerWire)).toEqual(canonical(kind, local));
        expect(canonical(kind, remote)).toEqual(canonical(kind, local));
      } catch (e) { throw new Error(`${site}: ${(e as Error).message}`); }

      // Date values survive as real Date objects on the client, never bare ISO strings
      if (kind === 'inboundLatestUpdatedAt') {
        const l = local as { updatedAt: Date } | null;
        expect(l).not.toBeNull();
        expect(l!.updatedAt).toBeInstanceOf(Date);
        expect((remote as { updatedAt: Date }).updatedAt).toBeInstanceOf(Date);
        expect((remote as { updatedAt: Date }).updatedAt.getTime()).toBe(l!.updatedAt.getTime());
      } else if (kind === 'inboundFirstAtByOrg') {
        for (const row of remote as FirstRow[]) {
          expect(row._min.createdAt).toBeInstanceOf(Date);
        }
        expect((remote as FirstRow[]).length).toBeGreaterThan(0);
      }
    }

    // Non-triviality pins: seeded rows actually match (parity is not 0==0 or []==[])
    const startsLocal = await localClient.run(TEN_CALL_SITE_QUERIES[0]!.q) as number;
    const notStartsLocal = await localClient.run(TEN_CALL_SITE_QUERIES[1]!.q) as number;
    expect(startsLocal).toBe(2);
    expect(notStartsLocal).toBe(2);

    const procCount = canonical('inboundCountByOrg', await localClient.run(TEN_CALL_SITE_QUERIES[3]!.q)) as CountRow[];
    expect(procCount).toEqual([{ orgId: 'org-a', _count: { _all: 2 } }, { orgId: 'org-b', _count: { _all: 1 } }].sort((a, b) => a.orgId.localeCompare(b.orgId)));

    // Independent raw SQL cross-check of two counts on the same scratch DB (bypasses Prisma client entirely)
    const raw = new Client({ connectionString: dbUrl });
    await raw.connect();
    try {
      const r1 = await raw.query(`SELECT COUNT(*)::int AS n FROM "Communication" WHERE "product" LIKE $1 AND "state" IN ('FAILED','EXPIRED') AND "createdAt" > $2::timestamp`, ['kiorly%', utcNaive(new Date(base - 6 * HOUR))]);
      expect(startsLocal).toBe(r1.rows[0].n);
      const failedLocal = await localClient.run(TEN_CALL_SITE_QUERIES[10]!.q) as number;
      expect(failedLocal).toBe(3); // org-a FAILED + org-a DEAD + org-b FAILED (RECEIVED excluded)
      const r2 = await raw.query(`SELECT COUNT(*)::int AS n FROM "InboundEventInbox" WHERE "state" IN ('FAILED','DEAD')`);
      expect(failedLocal).toBe(r2.rows[0].n);
    } finally { await raw.end(); }
  }, 120_000);

  it('REMOTE client fails closed 503 and makes 0 local Prisma calls when remote rejects (guard parity boundary)', async () => {
    const failingRemote = { call: jest.fn(async () => { throw new Error('simulated owner unreachable'); }) };
    const localSpy = jest.spyOn(prisma.communication, 'count');
    const remoteOnly = new OwnerDashboardReads({ prisma, env: { SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE: 'true' }, remote: failingRemote });
    await expect(remoteOnly.run(TEN_CALL_SITE_QUERIES[0]!.q)).rejects.toMatchObject({ status: 503, code: 'DASHBOARD_READ_UNAVAILABLE' });
    expect(failingRemote.call).toHaveBeenCalledTimes(1);
    expect(localSpy).not.toHaveBeenCalled();
  });
});
