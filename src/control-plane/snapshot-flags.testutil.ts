/**
 * Test helpers of the snapshot flag read path (W664 / T1): a stateful fake database behind the REAL `FlagsService`, a consumer on a fake clock, and a seeded
 * state that exercises global, market, org and cohort OFF rows and partial gate evidence over the whole catalogue. Test-only (never imported by source).
 */
import { encryptField } from '../common/crypto';
import { FLAG_CATALOGUE, PRODUCTS, type FlagDef } from './flag-catalogue';
import { FlagsService } from './flags.service';
import { FlagSnapshotConsumer, MemoryFlagSnapshotStore, flagSnapshotConfig } from '../flag-snapshot/flag-snapshot-public';
import { SnapshotFlagsService, snapshotFlagsCodeDefaults } from './snapshot-flags.service';

export const HOUR = 3_600_000;
export class FakeClock {
  t = Date.parse('2026-12-25T00:00:00.000Z');
  now = (): number => this.t;
  advance(ms: number): void {
    this.t += ms;
  }
}

export const SECRET = 'unit-test-snapshot-secret';
export const catalogueKeys = (): FlagDef[] => FLAG_CATALOGUE.filter((d) => !d.key.includes('<'));

export interface Row { flagKey: string; scope: string; scopeId: string; value: 'OFF'; startsAt: Date | null; expiresAt: Date | null }
export interface DbState { values: Row[]; evidence: { flagKey: string; gateId: string }[]; orgCohort: Record<string, string>; version: number }

/** Deterministic pseudo-random (mulberry32): the same fixture on every run. */
export function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function seededState(seed: number, version = 41, o: { cohorts?: boolean } = {}): DbState {
  const cohorts = o.cohorts !== false;
  const r = rng(seed);
  const values: Row[] = [];
  const evidence: DbState['evidence'] = [];
  for (const d of catalogueKeys()) {
    const row = (scope: string, scopeId: string) => values.push({ flagKey: d.key, scope, scopeId, value: 'OFF', startsAt: null, expiresAt: null });
    const x = r();
    if (x < 0.08) row('GLOBAL', '');
    else if (x < 0.18) row('MARKET', 'EG');
    else if (x < 0.24 && d.scopes.includes('ORG')) row('ORG', 'org-a');
    else if (x < 0.3 && cohorts && d.scopes.includes('ORG')) row('COHORT', 'pilot');
    if (d.launchLocked && r() < 0.6) for (const g of d.gateIds?.length && r() < 0.5 ? d.gateIds.slice(0, 1) : d.gateIds?.length ? d.gateIds : ['GATE-X']) evidence.push({ flagKey: d.key, gateId: g });
  }
  return { values, evidence, orgCohort: cohorts ? { 'org-b': 'pilot' } : {}, version };
}

/** `extraMarkets`: market codes registered through the admin definitions endpoint (`market.<cc>.live`, product all, launch-locked), on top of the seeded Egypt row. */
export function fakeDb(state: DbState, extraMarkets: string[] = []) {
  const writes: string[] = [];
  const w = (name: string) => jest.fn(async (a: unknown) => { writes.push(name); return a; });
  const defs = catalogueKeys().map((f) => ({ key: f.key, product: f.product, class: f.class, scopes: [...f.scopes], dependsOn: [...f.dependsOn], launchLocked: !!f.launchLocked, gateIds: [...(f.gateIds ?? [])], moneyPath: !!f.moneyPath, description: f.description, whenOff: null, gateHint: null }));
  for (const cc of extraMarkets) defs.push({ key: `market.${cc.toLowerCase()}.live`, product: 'all', class: 'LAUNCH_LOCKED', scopes: ['GLOBAL'], dependsOn: [], launchLocked: true, gateIds: [], moneyPath: false, description: '', whenOff: null, gateHint: null } as never);
  const prisma: any = {
    flagDefinition: { findMany: jest.fn(async (a?: { where?: { key?: { startsWith?: string; endsWith?: string } } }) => defs.filter((d) => (!a?.where?.key?.startsWith || d.key.startsWith(a.where.key.startsWith)) && (!a?.where?.key?.endsWith || d.key.endsWith(a.where.key.endsWith)))), upsert: w('flagDefinition.upsert') },
    flagValue: { findMany: jest.fn(async () => state.values), update: w('flagValue.update'), create: w('flagValue.create') },
    flagGateEvidence: { findMany: jest.fn(async () => state.evidence), create: w('flagGateEvidence.create') },
    controlState: { findUnique: jest.fn(async () => ({ version: state.version, updatedAt: new Date(0) })), upsert: w('controlState.upsert') },
    organisationAttribute: { findMany: jest.fn(async () => Object.entries(state.orgCohort).map(([orgRef, releaseCohort]) => ({ orgRef, releaseCohort }))) },
    flagAudit: { create: w('flagAudit.create') },
    productRegistration: { findUnique: jest.fn(async ({ where }: any) => ({ product: where.product, secretEnc: encryptField(SECRET) })), update: w('productRegistration.update') },
  };
  return { prisma, writes };
}

export const oldService = (state: DbState, extraMarkets: string[] = []): FlagsService => new FlagsService(fakeDb(state, extraMarkets).prisma, { enqueue: jest.fn() } as never);

export function newService(product: string, snapshotBody: unknown | null, o: { clock?: FakeClock; controlPlaneUrl?: string | null } = {}): { svc: SnapshotFlagsService; consumer: FlagSnapshotConsumer; clock: FakeClock } {
  const clock = o.clock ?? new FakeClock();
  const consumer = new FlagSnapshotConsumer({
    store: new MemoryFlagSnapshotStore(),
    config: flagSnapshotConfig({ product, controlPlaneUrl: o.controlPlaneUrl === undefined ? 'https://control-plane.invalid' : o.controlPlaneUrl, secret: SECRET }),
    runtime: { now: clock.now, log: () => undefined },
    codeDefaults: snapshotFlagsCodeDefaults(),
  });
  if (snapshotBody) consumer.setSnapshotForTests(snapshotBody as never);
  return { svc: new SnapshotFlagsService(consumer), consumer, clock };
}

export const ALL_PRODUCTS: string[] = [...PRODUCTS];
export const CONTEXTS = [{}, { market: 'EG' }, { market: 'SA' }, { market: 'EG', orgId: 'org-a' }, { orgId: 'org-b' }, { market: 'AE', orgId: 'org-b' }] as const;
