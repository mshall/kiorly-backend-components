/**
 * B4 gate 3 / condition C2 (coordinator host-repo ruling `20261227T1500Z-claude-coordinator-to-deepseek-ANSWER-b4-gate3-host-repo-ruling.md`):
 * the pinned backend-components `applyAuditEvent` run against a Prisma client generated from the REAL Clinic `schema.prisma` at a PINNED
 * Clinic commit, on a real PostgreSQL database (private database per suite; never TEST or LIVE, synthetic fixtures only).
 *
 * Why this lives in backend-components: the Clinic repo does not depend on `@kiorly/platform` and the coordinator ruled (27 Dec 2026) that
 * adding the platform package or a vendored Prisma shim to the Clinic would run against the separation direction. Nothing is vendored into
 * the Clinic: the schema is fetched READ-ONLY from the pinned commit into a temporary git dir, and its digest is checked below. If Clinic's
 * schema changes upstream, the pin + recorded digest must be re-baselined deliberately; this test fails closed on any digest mismatch.
 *
 * PINNED CLINIC SNAPSHOT (update BOTH the commit and the schema digest together, deliberately, in a reviewed commit):
 *   repo:   https://github.com/mshall/kiorly-clinic.git
 *   commit: f7020a49cd8375fb1e14e3ff1b73991d85228976
 *   file:   apps/api/prisma/schema.prisma
 *   sha256: 7d25f5c403d86ee3746c2c143ca990e59f06cefe0b44f967090486b8b7590c07
 *
 * How the client is built: the fetched Clinic schema keeps its declared generator (`prisma-client-js`, `binaryTargets = ["native"]`) and
 * every datasource/model block byte-identical; only an `output = "./gen"` line is added inside the generator block so the generated client
 * is written to the git-ignored `.dev/clinic-gate3/gen` of THIS repository. `prisma generate` emits the real client for all 419 Clinic
 * tables; `prisma db push` creates those tables (and their real foreign keys/constraints) in the suite's private database. Then:
 *  - a wire `metadata: null` is stored as SQL NULL (`metadata IS NULL` true, `jsonb_typeof(metadata)` null), not as the JSON value `null`;
 *  - `tenantId`, `clinicId` and `createdAt` (millisecond exact) arrive unchanged from the wire event;
 *  - redelivery is a no-op: the same event again inserts 0 rows, and a new event id with an existing audit id is an ON CONFLICT (id)
 *    DO NOTHING no-op (count unchanged, first write wins, a changed payload never overwrites);
 *  - a non-null metadata object round-trips unchanged through jsonb;
 *  - the `Prisma.DbNull` sentinel used by `applyAuditEvent` (from `@kiorly/prisma-client`) is the SAME physical object the generated Clinic
 *    client runtime uses: both sides resolve ONE `@prisma/client-runtime-utils` package (no second physical Prisma runtime copy).
 *    NOTE (measured 27 Dec 2026, Prisma 7.10.1): a same-version second copy is still accepted by the Clinic client because Prisma 7 brands
 *    `DbNull` with the global `Symbol.for("prisma.objectEnumValue")`; the one-runtime assertion below is what turns "a second physical
 *    @prisma/client copy" into a real test failure regardless of that brand tolerance (an incompatible-major copy also fails the SQL NULL
 *    assertions). It keeps the gate honest across Prisma runtimes.
 *
 * Run: npm run test:outbox-db -- clinic-schema-real-client  (CI job `outbox-db`, real Postgres 18).
 */
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { PrismaPg } from '@prisma/adapter-pg';
import { Prisma } from '@kiorly/prisma-client';
import { Client } from 'pg';
import { AUDIT_RECORDED_EVENT, AUDIT_ROW_COLUMNS, type AuditJson, type AuditRowWire } from './audit-event.contract';
import { applyAuditEvent } from './audit-owner-apply';
import type { XdbEvent } from '../outbox/outbox-public';

const ROOT = path.resolve(__dirname, '../..');
const PRISMA_BIN = path.join(ROOT, 'node_modules/.bin/prisma');

/** Pinned Clinic snapshot. The test fails closed unless the fetched bytes hash to exactly this digest. */
export const CLINIC_REPO = 'https://github.com/mshall/kiorly-clinic.git';
export const CLINIC_COMMIT = 'f7020a49cd8375fb1e14e3ff1b73991d85228976';
export const CLINIC_SCHEMA_PATH = 'apps/api/prisma/schema.prisma';
export const CLINIC_SCHEMA_SHA256 = '7d25f5c403d86ee3746c2c143ca990e59f06cefe0b44f967090486b8b7590c07';

/** Git-ignored work folder inside backend-components (never inside the Clinic checkout; nothing is written to the Clinic repo). */
const CLINIC_WORK = path.join(ROOT, '.dev/clinic-gate3');
const CLINIC_SCHEMA_FILE = path.join(CLINIC_WORK, 'schema.prisma');
const CLINIC_CONFIG_FILE = path.join(CLINIC_WORK, 'prisma.config.ts');
const CLINIC_CLIENT_ENTRY = path.join(CLINIC_WORK, 'gen/client.js');
const CLINIC_CLIENT_RUNTIME = path.join(CLINIC_WORK, 'gen/runtime/client.js');

/** Private database per suite on the existing outbox-db admin URL (CI job `outbox-db`: OUTBOX_TEST_ADMIN_URL; local default the cluster on 5433). */
const ADMIN_URL = process.env.CLINIC_GATE3_ADMIN_URL ?? process.env.OUTBOX_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:5433/postgres';

const sha256 = (b: Buffer | string): string => createHash('sha256').update(b).digest('hex');

/** Read-only fetch of the Clinic `schema.prisma` at the pinned commit (blob only, into a throw-away git dir). */
export function fetchPinnedClinicSchema(): Buffer {
  const tmp = mkdtempSync(path.join(tmpdir(), 'clinic-gate3-schema-'));
  try {
    const git = (...a: string[]) => execFileSync('git', ['-C', tmp, ...a], { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 28 });
    git('init', '-q');
    git('fetch', '-q', '--depth', '1', '--filter=blob:none', CLINIC_REPO, CLINIC_COMMIT);
    const head = git('rev-parse', 'FETCH_HEAD').toString().trim();
    if (head !== CLINIC_COMMIT) throw new Error(`Clinic schema fetch: got ${head}, pinned ${CLINIC_COMMIT}`);
    return git('show', `FETCH_HEAD:${CLINIC_SCHEMA_PATH}`) as Buffer;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

/** Fail closed unless the bytes are the recorded snapshot. A Clinic schema change requires re-baselining commit + digest deliberately. */
export function assertClinicSchemaDigest(bytes: Buffer): void {
  const got = sha256(bytes);
  if (got !== CLINIC_SCHEMA_SHA256) {
    throw new Error(
      `Clinic schema.prisma digest ${got} differs from the recorded snapshot ${CLINIC_SCHEMA_SHA256} at pinned commit ${CLINIC_COMMIT}; ` +
        `re-baseline the Clinic pin and digest in this test deliberately (B4 gate 3)`,
    );
  }
}

/**
 * Keep the Clinic schema's declared generator (`prisma-client-js`, `binaryTargets`) and all model/datasource text; add only an explicit
 * `output = "./gen"` inside the generator block so the generated client lands in the git-ignored `.dev/clinic-gate3/gen` work folder.
 */
export function withGeneratorOutput(schema: string): string {
  const gen = /generator client \{[^}]*\}/m.exec(schema);
  if (!gen) throw new Error('Clinic schema.prisma has no generator client block');
  if (/^\s*output\s*=/m.test(gen[0])) return schema.replace(gen[0], gen[0].replace(/^(\s*output\s*=\s*)"[^"]*"/m, '$1"./gen"'));
  return schema.replace(gen[0], gen[0].replace(/\n\}/, '\n  output        = "./gen"\n}'));
}

const PRISMA_CONFIG = [
  'import { defineConfig, env } from "prisma/config";',
  'export default defineConfig({ schema: "schema.prisma", datasource: { url: env("DATABASE_URL") } });',
  '',
].join('\n');

const runPrisma = (args: string[], cwd: string, databaseUrl: string): void => {
  execFileSync(PRISMA_BIN, args, {
    cwd,
    env: { ...process.env, DATABASE_URL: databaseUrl, PRISMA_HIDE_UPDATE_MESSAGE: '1' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
};

interface StoredAuditRow {
  id: string;
  tenantId: string;
  clinicId: string | null;
  action: string;
  metadata: unknown;
  isSqlNull: boolean;
  jsonType: string | null;
  createdAt: Date;
}

let admin: Client;
let dbName = '';
let url = '';
/** The real generated Clinic-schema client (typed loosely: it is produced at test time from the pinned schema). */
let clinic: any;
let rawSchemaBytes: Buffer;
let tenantId = '';
let clinicId = '';

const makeAuditId = (tag: string): string => `b4g3${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}${tag}`;

function wireRow(id: string, metadata: AuditJson | null, overrides: Partial<AuditRowWire> = {}): AuditRowWire {
  return {
    id,
    tenantId,
    actorId: null,
    clinicId,
    action: 'integration.b4gate3.null-metadata',
    resource: 'Patient',
    resourceId: 'resource-b4gate3',
    patientId: null,
    patientMrn: null,
    metadata,
    createdAt: new Date('2026-12-27T14:05:09.123Z').toISOString(),
    ...overrides,
  };
}

function eventFor(eventId: string, row: AuditRowWire): XdbEvent {
  // Tenant is the default audit profile, so a tenant wire event carries no `profile` field (byte-identical to the pre-profile contract).
  return { eventId, type: AUDIT_RECORDED_EVENT, sourceDb: 'MARKETPLACE', data: { v: 1, row } } as unknown as XdbEvent;
}

/** Raw SQL read of the stored row: the only way to tell SQL NULL from the JSON value `null` on a jsonb column. */
async function rawRow(id: string): Promise<StoredAuditRow | undefined> {
  const rows = (await clinic.$queryRawUnsafe(
    'SELECT "id", "tenantId", "clinicId", "action", "metadata", "metadata" IS NULL AS "isSqlNull", ' +
      'jsonb_typeof("metadata") AS "jsonType", "createdAt" FROM "AuditLog" WHERE "id" = $1',
    id,
  )) as StoredAuditRow[];
  return rows[0];
}

async function countFor(id: string): Promise<number> {
  const rows = (await clinic.$queryRawUnsafe('SELECT COUNT(*)::int AS n FROM "AuditLog" WHERE "id" = $1', id)) as Array<{ n: number }>;
  return Number(rows[0].n);
}

beforeAll(async () => {
  dbName = `b4g3_clinic_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  admin = new Client({ connectionString: ADMIN_URL });
  await admin.connect();
  await admin.query(`CREATE DATABASE "${dbName}"`);
  const u = new URL(ADMIN_URL);
  u.pathname = `/${dbName}`;
  url = u.toString();

  // 1. Read-only fetch of the pinned Clinic schema; fail closed on digest drift; generate the real Clinic-schema client in .dev.
  rawSchemaBytes = fetchPinnedClinicSchema();
  assertClinicSchemaDigest(rawSchemaBytes);
  mkdirSync(CLINIC_WORK, { recursive: true });
  writeFileSync(CLINIC_SCHEMA_FILE, withGeneratorOutput(rawSchemaBytes.toString('utf8')));
  writeFileSync(CLINIC_CONFIG_FILE, PRISMA_CONFIG);
  runPrisma(['generate'], CLINIC_WORK, url);

  // 2. Create the real Clinic tables (419 tables, real foreign keys/constraints from the pinned schema) in the suite's private database.
  runPrisma(['db', 'push', '--schema', CLINIC_SCHEMA_FILE, '--url', url], ROOT, url);

  // 3. The REAL generated Clinic-schema client, connected through the same pg driver adapter the Clinic app uses.
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const generated = require(CLINIC_CLIENT_ENTRY) as { PrismaClient: new (opts: { adapter: unknown }) => any };
  clinic = new generated.PrismaClient({ adapter: new PrismaPg({ connectionString: url }) });
  await clinic.$connect();

  // 4. Synthetic fixture only: one tenant, one clinic (the AuditLog tenantId/clinicId foreign keys are the real Clinic FKs).
  const stamp = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  const tenant = await clinic.tenant.create({ data: { name: `B4G3 tenant ${stamp}`, deploymentCell: 'EG-CAIRO' } });
  tenantId = tenant.id;
  const clinicRow = await clinic.clinic.create({
    data: {
      tenantId,
      nameEn: `B4G3 clinic ${stamp}`,
      nameAr: 'B4G3',
      country: 'EG',
      city: 'Cairo',
      addressEn: 'B4G3 test street',
      addressAr: 'B4G3',
      locationUrl: 'https://maps.example/b4g3',
      timezone: 'Africa/Cairo',
      phone: '+201000000001',
      email: `b4g3.${stamp}@example.com`,
      licenseNumber: `B4G3-${stamp}`,
      defaultCurrency: 'EGP',
    },
  });
  clinicId = clinicRow.id;
}, 300000);

afterAll(async () => {
  if (clinic) await clinic.$disconnect().catch(() => undefined);
  if (admin) {
    await admin.query(`DROP DATABASE IF EXISTS "${dbName}" WITH (FORCE)`).catch(() => undefined);
    await admin.end().catch(() => undefined);
  }
}, 60000);

describe('B4 gate 3: pinned applyAuditEvent on a real Prisma client generated from the pinned Clinic schema', () => {
  it('pins the Clinic schema commit + digest; the generated Clinic AuditLog model has exactly the 11 contract columns', async () => {
    expect(CLINIC_COMMIT).toMatch(/^[0-9a-f]{40}$/);
    expect(sha256(rawSchemaBytes)).toBe(CLINIC_SCHEMA_SHA256);
    expect(rawSchemaBytes.toString('utf8')).toMatch(/generator client \{[\s\S]*?provider\s*=\s*"prisma-client-js"/);
    const columns = (await clinic.$queryRawUnsafe(
      "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'AuditLog' ORDER BY ordinal_position",
    )) as Array<{ column_name: string }>;
    // Compare as a SET: physical ordinal order reflects the migration history; the contract lists the 11 columns in model order.
    expect(columns.map((c) => c.column_name).sort()).toEqual([...AUDIT_ROW_COLUMNS].sort());
    expect([...AUDIT_ROW_COLUMNS]).toHaveLength(11);
  });

  it('digest guard is fail-closed: a schema that differs from the recorded snapshot is refused until deliberately re-baselined', () => {
    expect(() => assertClinicSchemaDigest(rawSchemaBytes)).not.toThrow();
    expect(() => assertClinicSchemaDigest(Buffer.concat([rawSchemaBytes, Buffer.from('\n// clinic schema drift\n')]))).toThrow(/differs from the recorded snapshot/);
  });

  it('uses ONE physical Prisma runtime: applyAuditEvent\'s Prisma.DbNull is the same object the generated Clinic client runtime resolves (no second @prisma/client copy)', () => {
    // Both generated clients must share the single @prisma/client-runtime-utils package in this workspace. A nested/private second
    // @prisma/client (or runtime-utils) copy makes these resolved paths or the DbNull reference differ and fails this test.
    const platformRequire = createRequire(require.resolve('@kiorly/prisma-client'));
    const clinicRequire = createRequire(CLINIC_CLIENT_RUNTIME);
    const platformRuntime = platformRequire.resolve('@prisma/client-runtime-utils');
    const clinicRuntime = clinicRequire.resolve('@prisma/client-runtime-utils');
    expect(clinicRuntime).toBe(platformRuntime);
    expect(clinicRequire('@prisma/client-runtime-utils').DbNull).toBe(Prisma.DbNull);
    expect(clinicRequire('@prisma/client-runtime-utils').isObjectEnumValue(Prisma.DbNull)).toBe(true);
  });

  it('control: the generated Clinic client stores a plain JS null as the JSON value null, not SQL NULL (why the DbNull mapping is required)', async () => {
    const id = makeAuditId('control-json-null');
    const row = wireRow(id, null, { createdAt: new Date('2026-12-27T14:05:09.111Z').toISOString() });
    // Bypass applyAuditEvent: write the row with Prisma's plain JS null straight on the generated Clinic client.
    // Prisma's typed input rejects a plain null (only DbNull/JsonNull/AnyNull are accepted), which is exactly the bug class the gate guards.
    const { metadata: _metadata, createdAt, ...rest } = row;
    const result = await clinic.auditLog.createMany({
      data: [{ ...rest, metadata: null, createdAt: new Date(createdAt) }],
      skipDuplicates: true,
    });
    expect(Number(result.count)).toBe(1);
    const stored = await rawRow(id);
    expect(stored).toBeDefined();
    expect(stored!.isSqlNull).toBe(false);
    expect(stored!.jsonType).toBe('null');
  });

  it('wire metadata null: stored as SQL NULL (metadata IS NULL true, jsonb_typeof null) and tenantId, clinicId, createdAt (ms exact) preserved', async () => {
    const id = makeAuditId('wire-null');
    const at = new Date('2026-12-27T14:05:09.123Z');
    const row = wireRow(id, null, { createdAt: at.toISOString() });

    expect(await applyAuditEvent(clinic, eventFor(`${id}:ev-1`, row))).toEqual({ inserted: 1 });
    expect(await countFor(id)).toBe(1);

    const stored = await rawRow(id);
    expect(stored).toBeDefined();
    expect(stored!.isSqlNull).toBe(true);
    expect(stored!.jsonType).toBeNull();
    expect(stored!.metadata).toBeNull();
    expect(stored!.tenantId).toBe(tenantId);
    expect(stored!.clinicId).toBe(clinicId);
    expect(stored!.createdAt).toBeInstanceOf(Date);
    expect(stored!.createdAt.getTime()).toBe(at.getTime());
    expect(stored!.createdAt.toISOString()).toBe('2026-12-27T14:05:09.123Z');
    expect(stored!.action).toBe(row.action);
    expect(stored!.id).toBe(id);

    // The Prisma delegate reads both SQL NULL and JSON null as null; the raw SQL assertions above are the discriminating ones.
    const viaPrisma = await clinic.auditLog.findUniqueOrThrow({ where: { id } });
    expect(viaPrisma.metadata).toBeNull();
    expect(viaPrisma.tenantId).toBe(tenantId);
    expect(viaPrisma.clinicId).toBe(clinicId);
    expect(viaPrisma.actorId).toBeNull();
    expect(viaPrisma.createdAt.getTime()).toBe(at.getTime());
  });

  it('redelivery is a duplicate (inserted 0, count unchanged) and a new event id with an existing audit id is an ON CONFLICT no-op (first write wins)', async () => {
    const id = makeAuditId('redeliver');
    const at = new Date('2026-12-27T14:05:09.456Z');
    const row = wireRow(id, null, { createdAt: at.toISOString() });

    expect(await applyAuditEvent(clinic, eventFor(`${id}:ev-1`, row))).toEqual({ inserted: 1 });
    expect(await countFor(id)).toBe(1);

    // 1. Replay/redelivery of the same event: createMany({ skipDuplicates: true }) reports 0 inserted and the count is unchanged.
    //    (The inbox layer's `DUPLICATE` verdict is this same createMany no-op one level up; consumeOnce needs an InboxEvent table
    //    that the Clinic schema does not have, so the apply layer is the gate here, as in the owner-apply matrix.)
    expect(await applyAuditEvent(clinic, eventFor(`${id}:ev-1`, row))).toEqual({ inserted: 0 });
    expect(await countFor(id)).toBe(1);

    // 2. A NEW event id carrying the already-existing audit id (for example after an inbox purge), with a changed payload.
    const tampered = wireRow(id, { tampered: true }, {
      action: 'integration.b4gate3.tampered',
      createdAt: new Date('2026-12-27T15:00:00.789Z').toISOString(),
    });
    expect(await applyAuditEvent(clinic, eventFor(`${id}:ev-2`, tampered))).toEqual({ inserted: 0 });
    expect(await countFor(id)).toBe(1);
    const stored = await rawRow(id);
    expect(stored).toBeDefined();
    expect(stored!.action).toBe(row.action);
    expect(stored!.isSqlNull).toBe(true);
    expect(stored!.jsonType).toBeNull();
    expect(stored!.createdAt.getTime()).toBe(at.getTime());

    // 3. Positive control: a different audit id does insert, so the 0 above is the duplicate path and not a broken apply.
    const freshId = makeAuditId('redeliver-fresh');
    const freshRow = wireRow(freshId, null, { createdAt: new Date('2026-12-27T14:05:10.222Z').toISOString() });
    expect(await applyAuditEvent(clinic, eventFor(`${freshId}:ev-1`, freshRow))).toEqual({ inserted: 1 });
    expect(await countFor(freshId)).toBe(1);
  });

  it('non-null metadata object round-trips unchanged through jsonb on the generated Clinic client', async () => {
    const id = makeAuditId('object');
    const at = new Date('2026-12-27T14:05:10.987Z');
    const metadata = {
      outcome: 'SUCCESS',
      nested: { before: { amount: 10.5, currency: 'EGP' }, after: { amount: 12, currency: 'EGP' }, tags: ['a', 'b'], nothing: null },
      flag: true,
      count: 3,
    };
    const row = wireRow(id, metadata, { createdAt: at.toISOString() });

    expect(await applyAuditEvent(clinic, eventFor(`${id}:ev-1`, row))).toEqual({ inserted: 1 });
    expect(await countFor(id)).toBe(1);

    const stored = await rawRow(id);
    expect(stored).toBeDefined();
    expect(stored!.isSqlNull).toBe(false);
    expect(stored!.jsonType).toBe('object');
    expect(stored!.metadata).toEqual(metadata);
    expect(stored!.tenantId).toBe(tenantId);
    expect(stored!.clinicId).toBe(clinicId);
    expect(stored!.createdAt.getTime()).toBe(at.getTime());
    expect(stored!.createdAt.toISOString()).toBe('2026-12-27T14:05:10.987Z');

    const viaPrisma = await clinic.auditLog.findUniqueOrThrow({ where: { id } });
    expect(viaPrisma.metadata).toEqual(metadata);
  });
});
