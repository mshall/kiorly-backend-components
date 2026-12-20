import { INestApplication, type ModuleMetadata } from '@nestjs/common';
import { Test, type TestingModuleBuilder } from '@nestjs/testing';
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, JWK } from 'jose';
import request from 'supertest';
import { Client } from 'pg';
import { TOKEN_VERIFIER, JoseTokenVerifier } from '../auth/auth-public';
import { FlagsService } from '../control-plane/control-plane-public';
import { PrismaService } from '../prisma/prisma.service';
import { testDatabaseUrl } from './db-url';
import { STEP_UP_ACR } from '../common/auth';

/**
 * Integration test kit shared by every Kiorly service (marketplace, provider, platform): one Nest application on a private Postgres database, a local identity
 * provider key (signed bearer tokens), per-test reset, and the provider-neutral helpers. A service keeps only what is its own (its fakes of other services, seed
 * helpers) in a thin harness that calls createHarness(AppModule, ...). Synthetic data only.
 */

let keys: { privateKey: CryptoKey; jwk: JWK } | undefined;
async function getKeys() {
  if (!keys) {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const jwk = { ...(await exportJWK(publicKey)), kid: 'test-key', alg: 'RS256', use: 'sig' } as JWK;
    keys = { privateKey: privateKey as CryptoKey, jwk };
  }
  return keys;
}

export interface HarnessOptions<X extends object = {}> {
  /** `devMarketGate: false` for suites that assert the pristine seed (no gate evidence, exact flag versions). */
  devMarketGate?: boolean;
  /** The service's own HTTP setup (global pipes, filters, prefix). */
  setupApp?: (app: INestApplication) => void;
  /** Replace providers (fakes of other services). The token verifier is already overridden. */
  overrides?: (builder: TestingModuleBuilder, extra: X) => TestingModuleBuilder;
  /** Runs before the module compiles (start a fake server, set URLs) and returns service-specific members for the context. */
  before?: () => Promise<X> | X;
  /** After the application started: resolve what the service's helpers need. */
  after?: (app: INestApplication, extra: X) => void | Promise<void>;
  /** Called at the start and at the end of every reset (clear the service's fakes). */
  onReset?: (app: INestApplication, extra: X) => void | Promise<void>;
  onClose?: (extra: X) => void | Promise<void>;
}

export interface BaseCtx {
  app: INestApplication; prisma: PrismaService; flags: FlagsService;
  http: () => ReturnType<typeof request>;
  token(o?: { sub?: string; roles?: string[]; sid?: string; phone?: string; name?: string; aud?: string; iss?: string; email?: string; emailVerified?: boolean; claims?: Record<string, unknown> }): Promise<string>;
  logoutToken(o: { sub?: string; sid?: string; event?: string }): Promise<string>;
  as(sub: string, o?: { sid?: string; roles?: string[]; phone?: string; email?: string; emailVerified?: boolean; noStepUp?: boolean }): Promise<{ Authorization: string }>;
  get<T>(c: new (...a: any[]) => T): T;
  reset(): Promise<void>;
  close(): Promise<void>;
}


/**
 * Every suite starts from what a freshly migrated database holds (3 Dec 2026). The last test of a suite is not followed by a reset, so without this a suite
 * that sets its state up once (beforeAll, no per-test reset) inherited the previous suite's rows: it passed alone and failed in a full run depending on order
 * (lead-routing: a foreign console user; lead-onboarding: foreign partner connections). Emptied BEFORE the app boots, so whatever the app seeds at start-up
 * is there exactly as on a fresh database.
 */

/**
 * CI only stalled (survey beforeEach and release-cohort timed out at 30 s on GitHub; the same suites take 3 s locally, 4 Dec 2026): a fire-and-forget
 * write left over from an earlier test or suite can sit "idle in transaction" holding locks, so the next TRUNCATE or insert waits on it. Before every reset,
 * end such sessions of THIS test database (never another database) and log what they were doing, so the CI log names the leak.
 */
const LEAK_SQL = `SELECT pid, (now() - state_change)::text AS idle_for, left(query, 160) AS query, pg_terminate_backend(pid) AS ended FROM pg_stat_activity
  WHERE datname = current_database() AND pid <> pg_backend_pid() AND state IN ('idle in transaction', 'idle in transaction (aborted)') AND now() - state_change > interval '1 second'`;
const reportLeaks = (rows: Array<{ pid: number; idle_for: unknown; query: string }>) => { for (const r of rows) console.warn(`[harness] ended a leaked idle-in-transaction session pid=${r.pid} idle=${JSON.stringify(r.idle_for)} last=${r.query}`); };

/**
 * After a TRUNCATE hit lock_timeout: logs every other session of the TEST database that holds a lock on one of its tables (who, state, wait event, how long
 * in a transaction, query) and ends it. Any granted lock, even a read, blocks TRUNCATE; the holders are leftovers of earlier tests or suites.
 */
async function endBlockers() {
  const cl = new Client({ connectionString: testDatabaseUrl().replace(/\?schema=.*$/, '') }); await cl.connect();
  try {
    const rows = (await cl.query(`SELECT a.pid, a.state, a.wait_event_type, a.wait_event, (now() - a.xact_start)::text AS in_xact, left(a.query, 200) AS query,
        left(string_agg(DISTINCT c.relname, ',' ORDER BY c.relname), 300) AS tables
      FROM pg_locks l JOIN pg_stat_activity a ON a.pid = l.pid LEFT JOIN pg_class c ON c.oid = l.relation LEFT JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE a.datname = current_database() AND a.pid <> pg_backend_pid() AND l.granted AND l.locktype = 'relation' AND n.nspname = 'public'
      GROUP BY a.pid, a.state, a.wait_event_type, a.wait_event, a.xact_start, a.query`)).rows as Array<{ pid: number } & Record<string, unknown>>;
    for (const r of rows) { console.warn(`[harness] reset blocked by: ${JSON.stringify(r)}`); await cl.query('SELECT pg_terminate_backend($1)', [r.pid]); }
    if (!rows.length) console.warn('[harness] reset hit lock_timeout but no session holds a table lock any more (retrying)');
  } finally { await cl.end(); }
}

async function emptyDatabase() {
  const cl = new Client({ connectionString: testDatabaseUrl().replace(/\?schema=.*$/, '') }); await cl.connect();
  try {
    reportLeaks((await cl.query(LEAK_SQL)).rows);
    // CI root cause of the 30 s stalls (growth-slugs, release-cohort, survey; Postgres logged "skipping analyze ... lock not available"): autovacuum works on the
    // tables the previous suite wrote, and a TRUNCATE of every table waits on it table by table. The test database is emptied before every test, so
    // statistics are worthless here: switch autovacuum off for its tables (this test database only, never a real one).
    await cl.query(`DO $$ DECLARE t text; BEGIN FOR t IN SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace WHERE n.nspname = 'public' AND c.relkind = 'r'
      AND NOT coalesce(c.reloptions @> ARRAY['autovacuum_enabled=false'], false) LOOP EXECUTE format('ALTER TABLE public.%I SET (autovacuum_enabled = false, toast.autovacuum_enabled = false)', t); END LOOP; END $$`);
    const tables = (await cl.query(`SELECT tablename FROM pg_tables WHERE schemaname = 'public' AND tablename <> '_prisma_migrations'`)).rows.map((r) => `"${r.tablename}"`);
    for (let attempt = 1; ; attempt++) {
      try { if (tables.length) await cl.query(`TRUNCATE ${tables.join(',')} RESTART IDENTITY CASCADE`); break; }
      catch (e) { if (attempt >= 6 || !/40P01|deadlock detected|40001/.test(String((e as { message?: string }).message ?? e))) throw e; await new Promise((r) => setTimeout(r, 150 * attempt)); }
    }
  } finally { await cl.end(); }
}


export async function createHarness<X extends object = {}>(appModule: NonNullable<ModuleMetadata['imports']>[number], opts: HarnessOptions<X> = {}): Promise<BaseCtx & X> {
  await emptyDatabase();
  const extra = ((await opts.before?.()) ?? {}) as X;
  const { privateKey, jwk } = await getKeys();
  const verifier = new JoseTokenVerifier(createLocalJWKSet({ keys: [jwk] }) as any);
  let builder = Test.createTestingModule({ imports: [appModule] }).overrideProvider(TOKEN_VERIFIER).useValue(verifier);
  if (opts.overrides) builder = opts.overrides(builder, extra);
  const mod = await builder.compile();
  const app = mod.createNestApplication({ rawBody: true, logger: process.env.KX_TEST_LOGGER ? ['error'] : false }); // KX_TEST_LOGGER=1 prints the stack of every 500 (the HTTP filter logs it at error level)
  opts.setupApp?.(app);
  await app.init();
  const prisma = app.get(PrismaService);
  const flags = app.get(FlagsService);
  const sign = async (claims: Record<string, unknown>, o: { aud?: string; iss?: string; sub?: string }) =>
    new SignJWT(claims).setProtectedHeader({ alg: 'RS256', kid: 'test-key' }).setIssuer(o.iss ?? 'http://localhost:4400').setAudience(o.aud ?? (process.env.OIDC_AUDIENCE as string)).setSubject(o.sub ?? 'sub_x').setIssuedAt().setExpirationTime('15m').sign(privateKey);
  process.env.KX_ENV ??= 'test';
  await opts.after?.(app, extra);
  const ctx: BaseCtx = {
    app, prisma, flags,
    http: () => request(app.getHttpServer()),
    token: (o = {}) => sign({ kx_roles: o.roles ?? ['patient'], phone_number: o.phone ?? '+201000000001', name: o.name ?? 'Amira Samy', locale: 'ar', ...(o.sid ? { sid: o.sid } : {}), ...(o.email ? { email: o.email, email_verified: o.emailVerified === true } : {}), ...(o.roles?.includes('super_admin') && !o.claims?.acr && !o.claims?.noStepUp ? { acr: STEP_UP_ACR, amr: ['otp', 'totp', 'mfa'], auth_time: Math.floor(Date.now() / 1000) } : {}), ...(o.claims ?? {}) }, { aud: o.aud, iss: o.iss, sub: o.sub ?? 'sub_amira' }),
    logoutToken: (o) => sign({ events: { 'http://schemas.openid.net/event/backchannel-logout': {} }, ...(o.event ? { event: o.event } : {}), ...(o.sid ? { sid: o.sid } : {}) }, { aud: process.env.OIDC_AUDIENCE as string, sub: o.sub }),
    as: async (sub, o = {}) => ({ Authorization: `Bearer ${await ctx.token({ sub, sid: o.sid, roles: o.roles, phone: o.phone, email: o.email, emailVerified: o.emailVerified, claims: o.noStepUp ? { noStepUp: true } : undefined })}` }),
    get: (c) => app.get(c as any),
    reset: async () => {
      await opts.onReset?.(app, extra);
      // Pool exhaustion under the full CI suite: first queries after a slow previous test can hit
      // "timeout exceeded when trying to connect" — retry before treating it as a hard failure.
      const withPoolRetry = async <T>(fn: () => Promise<T>): Promise<T> => {
        for (let attempt = 1; ; attempt++) {
          try {
            return await fn();
          } catch (e) {
            const msg = String((e as { message?: string }).message ?? e);
            if (attempt < 6 && /timeout exceeded when trying to connect|Connection terminated|ECONNRESET|too many clients/i.test(msg)) {
              await new Promise((r) => setTimeout(r, 200 * attempt));
              continue;
            }
            throw e;
          }
        }
      };
      reportLeaks(await withPoolRetry(() => prisma.$queryRawUnsafe(LEAK_SQL)));
      const tables = await withPoolRetry(() => prisma.$queryRaw<{ tablename: string }[]>`SELECT tablename FROM pg_tables WHERE schemaname=current_schema() AND tablename <> '_prisma_migrations'`);
      // A fire-and-forget write of the previous test (an outbox flush, a visitor-consent insert) can still hold a row lock when the next reset starts; TRUNCATE then loses the deadlock race (40P01, seen once in three full runs). The victim is retried: the other transaction commits and the truncate goes through.
      for (let attempt = 1; ; attempt++) {
        try {
          // a bounded wait instead of a silent 30 s hook timeout: on lock_timeout (55P03) the blockers are logged and ended, then the TRUNCATE retries
          // interactive transaction with its own limit: a TRUNCATE of every table took 6 s on a loaded CI runner, past Prisma's 5 s default
          await prisma.$transaction(async (tx) => { await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '10s'`); await tx.$executeRawUnsafe(`TRUNCATE ${tables.map((t) => `"${t.tablename}"`).join(',')} RESTART IDENTITY CASCADE`); }, { timeout: 60_000, maxWait: 20_000 });
          break;
        } catch (e) {
          const msg = String((e as { message?: string }).message ?? e);
          if (attempt < 6 && /timeout exceeded when trying to connect|Connection terminated|ECONNRESET|too many clients/i.test(msg)) {
            await new Promise((r) => setTimeout(r, 200 * attempt));
            continue;
          }
          if (attempt < 6 && /55P03|lock timeout|canceling statement due to lock timeout/i.test(msg)) { await endBlockers(); continue; }
          if (attempt >= 6 || !/40P01|deadlock detected|40001/.test(msg)) throw e;
          await new Promise((r) => setTimeout(r, 150 * attempt));
        }
      }
      await flags.seed();
      // TEST FIXTURE — DEV label, not a real gate: Egypt must be live for the booking/search suites (see prisma/seed.ts)
      // direct insert (no audit/bump/outbox) so suites asserting flag versions and outbox contents stay pristine
      // upsert: a timed-out prior beforeEach can leave the DEV row while the next reset re-seeds
      if (opts.devMarketGate !== false) {
        await prisma.flagGateEvidence.upsert({
          where: { flagKey_gateId: { flagKey: 'market.eg.live', gateId: 'DEV-TEST-FIXTURE-NOT-A-REAL-GATE' } },
          create: { flagKey: 'market.eg.live', gateId: 'DEV-TEST-FIXTURE-NOT-A-REAL-GATE', approver: 'test fixture', approvedOn: new Date(), documentUrl: 'https://dev.invalid/test-fixture', recordedBy: 'TEST_FIXTURE' },
          update: { approvedOn: new Date() },
        });
        flags.invalidate();
      }
      await opts.onReset?.(app, extra);
    },
    close: async () => { await app.close(); await opts.onClose?.(extra); },
  };
  return Object.assign(ctx, extra);
}
