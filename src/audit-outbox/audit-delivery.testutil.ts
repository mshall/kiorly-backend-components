/**
 * Test-only harness for the audit delivery topology (P12-19 B4 gate 1 now; P12-20 kill/restart/replay extends it). Needs a REAL PostgreSQL; never imported by shipped code.
 *
 * Shape: a rig is one set of private databases plus any number of relay INSTANCES over them. An instance is what one process is: its own PrismaService clients,
 * its own OutboxService and CrossDbEvents, optionally the audit-owner subscription. The producer side is a plain instance with no subscription ("producer-side
 * CrossDbEvents present without subscriptions"); the owner side is an instance that called `registerAuditOwner`. Both see the same outbox rows.
 *  - SINGLE: one database holds OutboxEvent, InboxEvent and AuditLog (the TEST situation today: services sharing one database).
 *  - SPLIT: three databases (MARKETPLACE producer outbox, PROVIDER, PLATFORM owner inbox and audit table), each instance holds a client for all three, as `DataClients` does.
 * P12-20 extends this by adding instance kill (`instance.close()` mid-batch then `rig.instance(...)` again), lease expiry via `rig.q`, and larger `produce` batches.
 * Evidence class of what runs here: FIXTURE_TESTED (real Postgres, in-process relay, no network transport, no Nest bootstrap).
 */
import { Client, Pool } from 'pg';
import { Prisma } from '@kiorly/prisma-client';
import { DataClients } from '../prisma/data-split/data-clients';
import type { DataSplitConfig } from '../prisma/data-split/data-split-config';
import { PrismaService } from '../prisma/prisma.service';
import { CrossDbEvents, OutboxService } from '../outbox/outbox-public';
import type { DatabaseName } from '../common/consumer-inputs';
import type { AuditProfileName } from './audit-event.contract';
import { registerAuditOwner } from './audit-owner-apply';
import { withAuditOutbox } from './with-audit-outbox';


/** The owner-side tx contract (`consumeOnce` + `applyAuditEvent`) on a real pg pool, for the tenant-shaped table the generated client lacks. */
export class PgOwnerClient {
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

export type Topology = 'SINGLE' | 'SPLIT';
export type ClaimMode = 'off' | 'lease';
export const DB_NAMES: readonly DatabaseName[] = ['MARKETPLACE', 'PROVIDER', 'PLATFORM'];

const OUTBOX_DDL = `
CREATE TABLE "OutboxEvent" (
  "id" TEXT NOT NULL, "type" TEXT NOT NULL, "aggregateType" TEXT NOT NULL, "aggregateId" TEXT NOT NULL, "target" TEXT NOT NULL DEFAULT 'INTERNAL',
  "payload" JSONB NOT NULL, "status" TEXT NOT NULL DEFAULT 'PENDING', "attempts" INTEGER NOT NULL DEFAULT 0,
  "nextAttemptAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "lastError" TEXT, "dedupeKey" TEXT,
  "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "sentAt" TIMESTAMP(3),
  "claimedBy" TEXT, "claimToken" TEXT, "leaseExpiresAt" TIMESTAMP(3),
  CONSTRAINT "OutboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "OutboxEvent_dedupeKey_key" ON "OutboxEvent"("dedupeKey");`;
const INBOX_DDL = `
CREATE TABLE "InboxEvent" (
  "id" TEXT NOT NULL, "consumer" TEXT NOT NULL, "eventId" TEXT NOT NULL, "sourceDb" TEXT NOT NULL, "type" TEXT NOT NULL, "payload" JSONB NOT NULL,
  "status" TEXT NOT NULL DEFAULT 'RECEIVED', "receivedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "processedAt" TIMESTAMP(3),
  CONSTRAINT "InboxEvent_pkey" PRIMARY KEY ("id")
);
CREATE UNIQUE INDEX "InboxEvent_consumer_eventId_key" ON "InboxEvent"("consumer", "eventId");`;
const ACTOR_AUDIT_DDL = `CREATE TABLE "AuditLog" ("id" TEXT NOT NULL, "actor" TEXT NOT NULL, "action" TEXT NOT NULL, "resource" TEXT NOT NULL, "resourceId" TEXT, "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id"));`;
const TENANT_AUDIT_DDL = `CREATE TABLE "AuditLog" (
  "id" TEXT NOT NULL, "tenantId" TEXT NOT NULL, "actorId" TEXT, "clinicId" TEXT, "action" TEXT NOT NULL, "resource" TEXT NOT NULL, "resourceId" TEXT, "patientId" TEXT, "patientMrn" TEXT,
  "metadata" JSONB, "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, CONSTRAINT "AuditLog_pkey" PRIMARY KEY ("id"));`;
const BIZ_DDL = `CREATE TABLE w_biz (id TEXT PRIMARY KEY);`;

const RELAY_ENV = ['OUTBOX_CLAIM_MODE', 'OUTBOX_CLAIM_SCOPE', 'OUTBOX_MAX_ATTEMPTS', 'OUTBOX_FOREIGN_CHECK_MS', 'OUTBOX_LEASE_MS', 'OUTBOX_HANDLER_TIMEOUT_MS', 'OUTBOX_JITTER', 'OUTBOX_BATCH_SIZE', 'OUTBOX_CONCURRENCY', 'DATA_SPLIT_ENABLED'] as const;

export interface RigOptions { adminUrl: string; topology: Topology; profile: AuditProfileName; claimMode: ClaimMode; maxAttempts?: number }
export interface RelayInstance {
  readonly name: string;
  readonly subscribed: boolean;
  readonly outbox: OutboxService;
  readonly crossDb: CrossDbEvents;
  readonly clients: DataClients;
  /** One `CrossDbEvents.processAll` pass (the per-database xdb relay, the path of a SPLIT process). */
  processAll(limit?: number): ReturnType<CrossDbEvents['processAll']>;
  /** One monolith `OutboxService.processBatch` pass (the SINGLE-mode relay path). */
  processBatch(limit?: number): ReturnType<OutboxService['processBatch']>;
  close(): Promise<void>;
}

export interface OutboxRowState { id: string; type: string; target: string; status: string; attempts: number; lastError: string | null; claimedBy: string | null; leaseExpiresAt: Date | null; dedupeKey: string | null }

let envDepth = 0; let envSaved: Record<string, string | undefined> = {};

/** A set of private databases (created here, dropped in `close`) plus the instances that relay over them. */
export class AuditDeliveryRig {
  readonly urls: Record<DatabaseName, string>;
  private readonly dbNames: string[] = [];
  private readonly qs = new Map<string, Client>();
  private readonly prismas: PrismaService[] = [];
  private readonly pools: Pool[] = [];
  private readonly instances: RelayInstance[] = [];
  private admin!: Client;

  private constructor(readonly opts: RigOptions, urls: Record<DatabaseName, string>) { this.urls = urls; }

  static async create(opts: RigOptions): Promise<AuditDeliveryRig> {
    const rig = new AuditDeliveryRig(opts, { MARKETPLACE: '', PROVIDER: '', PLATFORM: '' });
    rig.admin = new Client({ connectionString: opts.adminUrl }); await rig.admin.connect();
    const tag = `b4g1_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
    const audit = opts.profile === 'tenant' ? TENANT_AUDIT_DDL : ACTOR_AUDIT_DDL;
    const make = async (suffix: string, ddl: string): Promise<string> => {
      const name = `${tag}_${suffix}`; rig.dbNames.push(name);
      await rig.admin.query(`CREATE DATABASE "${name}"`);
      const u = new URL(opts.adminUrl); u.pathname = `/${name}`; const url = u.toString();
      const q = new Client({ connectionString: url }); await q.connect(); await q.query(ddl); rig.qs.set(url, q);
      return url;
    };
    if (opts.topology === 'SINGLE') {
      const url = await make('one', [OUTBOX_DDL, INBOX_DDL, audit, BIZ_DDL].join('\n'));
      (rig as any).urls = { MARKETPLACE: url, PROVIDER: url, PLATFORM: url };
    } else {
      (rig as any).urls = {
        MARKETPLACE: await make('mkt', [OUTBOX_DDL, INBOX_DDL, BIZ_DDL].join('\n')),
        PROVIDER: await make('prov', [OUTBOX_DDL, INBOX_DDL].join('\n')),
        PLATFORM: await make('plat', [OUTBOX_DDL, INBOX_DDL, audit].join('\n')),
      };
    }
    return rig;
  }

  /** Raw pg client of one database name (SINGLE: the same client for all three names). */
  q(db: DatabaseName): Client { return this.qs.get(this.urls[db])!; }
  private uniqueUrls(): string[] { return [...new Set(DB_NAMES.map((d) => this.urls[d]))]; }

  async reset(): Promise<void> {
    for (const url of this.uniqueUrls()) {
      const tables = (await this.qs.get(url)!.query(`SELECT tablename FROM pg_tables WHERE schemaname='public'`)).rows.map((r) => `"${r.tablename}"`).join(',');
      await this.qs.get(url)!.query(`TRUNCATE ${tables}`);
    }
  }

  /**
   * Run `fn` with the relay environment of this rig (claim mode, attempt cap, no foreign-census gap). Re-entrant across concurrent calls: the environment is applied by the
   * first call in flight and restored by the last, so overlapping relay passes (the concurrent-relay case, P12-20 kill runs) never leak or clear each other's settings.
   */
  async withEnv<T>(fn: () => Promise<T> | T, extra: Record<string, string> = {}): Promise<T> {
    if (envDepth === 0) {
      envSaved = {};
      for (const k of RELAY_ENV) { envSaved[k] = process.env[k]; delete process.env[k]; }
      const env: Record<string, string> = { OUTBOX_FOREIGN_CHECK_MS: '0', OUTBOX_JITTER: 'off', OUTBOX_MAX_ATTEMPTS: String(this.opts.maxAttempts ?? 8), ...(this.opts.claimMode === 'lease' ? { OUTBOX_CLAIM_MODE: 'lease', OUTBOX_LEASE_MS: '60000', OUTBOX_HANDLER_TIMEOUT_MS: '30000' } : {}), ...extra };
      for (const [k, v] of Object.entries(env)) process.env[k] = v;
    }
    envDepth++;
    try { return await fn(); } finally {
      envDepth--;
      if (envDepth === 0) for (const k of RELAY_ENV) { if (envSaved[k] === undefined) delete process.env[k]; else process.env[k] = envSaved[k]; }
    }
  }

  private prismaFor(url: string): PrismaService {
    const saved = process.env.DATABASE_URL; process.env.DATABASE_URL = url;
    try { const p = new PrismaService(); this.prismas.push(p); return p; } finally { if (saved === undefined) delete process.env.DATABASE_URL; else process.env.DATABASE_URL = saved; }
  }
  /** Client of the owner database for this profile: the real generated client (actor) or the real-pg tenant adapter that keeps the outbox surface of the real client. */
  private ownerAwareClient(url: string): PrismaService {
    const prisma = this.prismaFor(url);
    if (this.opts.profile === 'actor') return prisma;
    const pool = new Pool({ connectionString: url, max: 4 });
    // ORDER 20261230T0311Z: an idle pooled connection can be terminated by the server/teardown (57P01); pg reports that on the pool as an 'error' event.
    // Without a listener Node turns it into an unhandled error and fails an unrelated test; the rig still fails on any real query error.
    pool.on('error', () => { /* terminated idle connection (57P01/admin shutdown): no assertion depends on it */ });
    this.pools.push(pool);
    const pg = new PgOwnerClient(pool);
    return new Proxy(prisma, { get: (t, k) => { if (k === '$transaction') return (fn: (tx: any) => Promise<unknown>) => pg.$transaction(fn); const v = Reflect.get(t, k, t); return typeof v === 'function' ? v.bind(t) : v; } }) as PrismaService;
  }

  /** A relay process. `subscribed` = it called `registerAuditOwner` (the owner side); false = the producer side with CrossDbEvents present and no subscription. */
  async instance(name: string, o: { subscribed: boolean }): Promise<RelayInstance> {
    return this.withEnv(() => {
      const main = this.ownerAwareClient(this.urls.MARKETPLACE);
      const split = this.opts.topology === 'SPLIT';
      const cfg: DataSplitConfig = { enabled: split, distinct: split, urls: this.urls, warnings: [] };
      const clients = new DataClients(main, cfg, ((db: DatabaseName, url: string) => this.ownerAwareClient(url)) as never);
      const outbox = new OutboxService(main);
      const crossDb = new CrossDbEvents(outbox, clients);
      if (o.subscribed) registerAuditOwner(crossDb, { ownerDb: 'PLATFORM', profile: this.opts.profile });
      const inst: RelayInstance = {
        name, subscribed: o.subscribed, outbox, crossDb, clients,
        processAll: (limit) => this.withEnv(() => crossDb.processAll(limit)),
        processBatch: (limit) => this.withEnv(() => outbox.processBatch(limit)),
        close: async () => { /* clients are closed with the rig; P12-20 may override to simulate a kill */ },
      };
      this.instances.push(inst);
      return inst;
    });
  }

  /** The producer: a real `withAuditOutbox` extension on a real PrismaService of the producer database. */
  producer() {
    const base = this.prismaFor(this.urls.MARKETPLACE);
    const ext: any = withAuditOutbox(base, { mode: 'outbox', ownerDb: 'PLATFORM', sourceDb: 'MARKETPLACE', profile: this.opts.profile });
    const data = (i: number, extra: Record<string, unknown> = {}) => (this.opts.profile === 'tenant'
      ? { tenantId: `t${i % 5}`, actorId: `u${i}`, action: 'invoice.void', resource: 'Invoice', resourceId: `inv${i}`, patientId: null, metadata: { i }, ...extra }
      : { actor: `u${i}`, action: 'growth.erase', resource: 'Subject', resourceId: `s${i}`, metadata: { i }, ...extra });
    return {
      ext,
      /** One business transaction (biz row + audit row) per call; returns the audit row the producer wrote. */
      write: async (i: number, extra: Record<string, unknown> = {}): Promise<any> => ext.$transaction(async (tx: any) => { await tx.$executeRawUnsafe(`INSERT INTO w_biz (id) VALUES ('b${i}-${Math.random().toString(36).slice(2, 8)}')`); return tx.auditLog.create({ data: data(i, extra) }); }),
    };
  }

  /** Make every PENDING/FAILED outbox row due now and clear its backoff (does not touch attempts or status). */
  async makeDue(): Promise<void> {
    for (const url of this.uniqueUrls()) await this.qs.get(url)!.query(`UPDATE "OutboxEvent" SET "nextAttemptAt" = now() - interval '1 minute' WHERE status IN ('PENDING','FAILED')`);
  }
  /** Insert a raw outbox row (a non-audit xdb event, a pre-aged row, a poison payload) into the producer database. */
  async insertOutbox(r: { id: string; type: string; target?: string; payload?: unknown; attempts?: number; status?: string; leaseExpired?: boolean }): Promise<void> {
    await this.q('MARKETPLACE').query(
      `INSERT INTO "OutboxEvent" (id,type,"aggregateType","aggregateId",target,payload,status,attempts,"nextAttemptAt","claimedBy","claimToken","leaseExpiresAt","createdAt") VALUES ($1,$2,'Test',$1,$3,$4::jsonb,$5,$6, now() - interval '1 minute',$7,$8, CASE WHEN $9::boolean THEN now() - interval '1 minute' END, now() - interval '2 minute')`,
      [r.id, r.type, r.target ?? 'DB:PLATFORM', JSON.stringify(r.payload ?? { sourceDb: 'MARKETPLACE', targets: ['PLATFORM'], data: {} }), r.status ?? 'PENDING', r.attempts ?? 0, r.leaseExpired ? 'dead-relay' : null, r.leaseExpired ? 'dead-token' : null, !!r.leaseExpired]);
  }
  async outboxRows(type?: string): Promise<OutboxRowState[]> {
    const out: OutboxRowState[] = [];
    for (const url of this.uniqueUrls()) {
      const rs = (await this.qs.get(url)!.query(`SELECT id,type,target,status,attempts,"lastError","claimedBy","leaseExpiresAt","dedupeKey" FROM "OutboxEvent" ${type ? 'WHERE type = $1' : ''} ORDER BY "createdAt", id`, type ? [type] : [])).rows;
      out.push(...rs.map((r) => ({ ...r, attempts: Number(r.attempts), lastError: r.lastError, claimedBy: r.claimedBy, leaseExpiresAt: r.leaseExpiresAt })));
    }
    return out;
  }
  async ownerAuditRows(): Promise<any[]> { return (await this.q('PLATFORM').query(`SELECT *, "createdAt" AT TIME ZONE 'UTC' AS "createdAtUtc" FROM "AuditLog" ORDER BY id`)).rows.map(({ createdAtUtc, ...r }) => ({ ...r, createdAt: createdAtUtc })); }
  async ownerInboxRows(): Promise<any[]> { return (await this.q('PLATFORM').query(`SELECT consumer,"eventId","sourceDb",type,status,"processedAt" FROM "InboxEvent" ORDER BY "eventId"`)).rows; }
  async localAuditCount(): Promise<number> { return Number((await this.q('MARKETPLACE').query(`SELECT COUNT(*)::int n FROM "AuditLog"`).catch(() => ({ rows: [{ n: 0 }] }))).rows[0].n); }

  async close(): Promise<void> {
    for (const i of this.instances) await i.close().catch(() => undefined);
    for (const p of this.prismas) await p.$disconnect().catch(() => undefined);
    for (const p of this.pools) await p.end().catch(() => undefined);
    for (const q of this.qs.values()) await q.end().catch(() => undefined);
    for (const n of this.dbNames) await this.admin.query(`DROP DATABASE IF EXISTS "${n}" WITH (FORCE)`).catch(() => undefined);
    await this.admin.end().catch(() => undefined);
  }
}

