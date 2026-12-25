import { FLAG_CATALOGUE } from './flag-catalogue';
import { FlagsService } from './flags.service';
import { flagAndStats, snapshotColdPolicy, snapshotRestriction, type FlagDecisionOverlay } from './flag-decision-overlay';
import { fakeFetch, flag, harness, HOUR, ok, snap } from '../flag-snapshot/flag-snapshot.testkit.testutil';

/**
 * AH-C2 F3 (W540): KIORLY_FLAGS_SNAPSHOT_MODE=and. A product on its own database holds NO operator FlagValue rows (fake Prisma below: `flagValue` empty), so the local evaluator says ON for a flag the
 * operator switched OFF. With mode `and` the REAL signed-snapshot consumer (not a stub) can only restrict. Default (mode unset) is today's behaviour exactly.
 */
const ORDINARY = 'clinic.payers_tpa'; // MODULE, no launch lock
const LOCKED = FLAG_CATALOGUE.find((f) => f.launchLocked && f.product && !f.moneyPath)?.key ?? FLAG_CATALOGUE.find((f) => f.launchLocked)!.key;

function fakePrisma(keys: string[]) {
  const defs = keys.map((k) => {
    const f = FLAG_CATALOGUE.find((x) => x.key === k)!;
    return { key: f.key, product: f.product, class: f.class, scopes: [...f.scopes], dependsOn: [...f.dependsOn], launchLocked: !!f.launchLocked, gateIds: [...(f.gateIds ?? [])], moneyPath: !!f.moneyPath, description: f.description, whenOff: f.whenOff ?? null, gateHint: f.gateHint ?? null };
  });
  return {
    flagDefinition: { findMany: jest.fn(async () => defs), findUnique: jest.fn(async ({ where }: any) => defs.find((d) => d.key === where.key) ?? null) },
    flagValue: { findMany: jest.fn(async () => []), findUnique: jest.fn(async () => null) }, // operator OFF rows are NOT here: that is the F3 situation
    flagGateEvidence: { findMany: jest.fn(async () => []) },
    controlState: { findUnique: jest.fn(async () => ({ version: 1, updatedAt: new Date(0) })) },
    organisationAttribute: { findMany: jest.fn(async () => []) },
  } as any;
}
const overlayOf = (c: { evaluate: (k: string, x: any) => any }): FlagDecisionOverlay => ({ evaluate: (k, x) => { const d = c.evaluate(k, x); return { enabled: d.enabled, enforced: d.enforced, reason: d.reason }; } });
const svc = (overlay?: FlagDecisionOverlay) => new FlagsService(fakePrisma([ORDINARY, LOCKED]), {} as any, overlay);

const SAVED = { m: process.env.KIORLY_FLAGS_SNAPSHOT_MODE, p: process.env.KIORLY_FLAGS_SNAPSHOT_COLD_POLICY };
beforeEach(() => { delete process.env.KIORLY_FLAGS_SNAPSHOT_MODE; delete process.env.KIORLY_FLAGS_SNAPSHOT_COLD_POLICY; flagAndStats.restricted = flagAndStats.coldClosed = flagAndStats.overlayErrors = 0; flagAndStats.keys.clear(); });
afterAll(() => { for (const [k, v] of [['KIORLY_FLAGS_SNAPSHOT_MODE', SAVED.m], ['KIORLY_FLAGS_SNAPSHOT_COLD_POLICY', SAVED.p]] as const) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });

async function fresh(flags = [flag(ORDINARY, { values: { global: 'OFF' } })], version = 1) {
  const h = harness({ steps: [ok(snap(version, flags))] });
  expect(await h.c.refresh()).toBe(true);
  return h;
}

describe('F3: mode and, through FlagsService with the real consumer', () => {
  it('RED CASE (today): an operator-OFF flag is invisible locally, so it evaluates ON without the mode', async () => {
    const h = await fresh();
    expect((await svc(overlayOf(h.c)).evaluate(ORDINARY, { market: 'EG' })).effective).toBe(true);
  });

  it('mode and: the same flag is OFF (OFF_SNAPSHOT) and assertEnabled answers 403 FEATURE_DISABLED', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    const h = await fresh();
    const s = svc(overlayOf(h.c));
    expect(await s.evaluate(ORDINARY, { market: 'EG' })).toMatchObject({ effective: false, reason: 'OFF_SNAPSHOT' });
    await expect(s.assertEnabled(ORDINARY, { market: 'EG' })).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(flagAndStats.restricted).toBeGreaterThan(0);
  });

  it('market OFF in the snapshot blocks only that market; another market stays ON', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    const h = await fresh([flag(ORDINARY, { values: { markets: { SA: 'OFF' } } })]);
    const s = svc(overlayOf(h.c));
    expect((await s.evaluate(ORDINARY, { market: 'SA' })).effective).toBe(false);
    expect((await s.evaluate(ORDINARY, { market: 'EG' })).effective).toBe(true);
  });

  it('a snapshot never turns anything ON: local OFF stays OFF whatever the snapshot says', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    const h = await fresh([flag(ORDINARY)]); // snapshot: ON
    const prisma = fakePrisma([ORDINARY]);
    prisma.flagValue.findMany = jest.fn(async () => [{ flagKey: ORDINARY, scope: 'GLOBAL', scopeId: '', value: 'OFF', startsAt: null, expiresAt: null }]);
    const s = new FlagsService(prisma, {} as any, overlayOf(h.c));
    expect((await s.evaluate(ORDINARY, { market: 'EG' })).effective).toBe(false);
  });

  it('STALE and EXPIRED snapshots keep serving the LAST KNOWN value (an operator OFF is never forgotten, never defaulted to ON)', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    const h = await fresh();
    const s = svc(overlayOf(h.c));
    h.clock.advance(2 * HOUR); expect(h.c.cacheState()).toBe('STALE');
    expect((await s.evaluate(ORDINARY, { market: 'EG' })).effective).toBe(false);
    h.clock.advance(48 * HOUR); expect(h.c.cacheState()).toBe('EXPIRED');
    expect((await s.evaluate(ORDINARY, { market: 'EG' })).effective).toBe(false);
  });

  it('an unavailable control plane after a good snapshot: refresh failures keep the last known OFF', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    const h = harness({ steps: [ok(snap(1, [flag(ORDINARY, { values: { global: 'OFF' } })])), new Error('network down'), new Error('network down')] });
    await h.c.refresh(); await h.c.refresh(); await h.c.refresh();
    expect((await svc(overlayOf(h.c)).evaluate(ORDINARY, { market: 'EG' })).effective).toBe(false);
  });

  it('COLD (no snapshot ever) defaults to fail-safe CLOSED, and a launch-locked flag is OFF', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    const h = harness({ config: {} });
    expect(h.c.cacheState()).toBe('COLD');
    const s = svc(overlayOf(h.c));
    expect(await s.evaluate(ORDINARY, { market: 'EG' })).toMatchObject({ effective: false, reason: 'OFF_SNAPSHOT' });
    expect((await s.evaluate(LOCKED, { market: 'EG' })).effective).toBe(false);
    expect(flagAndStats.coldClosed).toBeGreaterThan(0);
  });

  it('UNMANAGED (control plane URL missing: the misconfiguration of the cutover) is also CLOSED in mode and', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    const h = harness({ config: { controlPlaneUrl: null } });
    expect(h.c.cacheState()).toBe('UNMANAGED');
    expect(await svc(overlayOf(h.c)).evaluate(ORDINARY, { market: 'EG' })).toMatchObject({ effective: false, reason: 'OFF_SNAPSHOT' });
  });

  it('cold policy local: ordinary flags follow the local decision; launch-locked stays OFF', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and'; process.env.KIORLY_FLAGS_SNAPSHOT_COLD_POLICY = 'local';
    const h = harness({ config: { controlPlaneUrl: null } });
    const s = svc(overlayOf(h.c));
    expect((await s.evaluate(ORDINARY, { market: 'EG' })).effective).toBe(true);
    const cold = harness({ options: { coldOrdinary: (k) => k === ORDINARY } }); // the product catalogue's cold-ordinary class (Module)
    const s2 = svc(overlayOf(cold.c));
    expect((await s2.evaluate(ORDINARY, { market: 'EG' })).effective).toBe(true);
    expect((await s2.evaluate(LOCKED, { market: 'EG' })).effective).toBe(false);
  });

  it('an overlay that throws is treated as no snapshot (closed by default) and never throws to the caller', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    const boom: FlagDecisionOverlay = { evaluate: () => { throw new Error('boom'); } };
    expect((await svc(boom).evaluate(ORDINARY, { market: 'EG' })).effective).toBe(false);
    expect(flagAndStats.overlayErrors).toBe(1);
  });

  it('backward compatible: no overlay, mode unset, mode off or shadow never consult the snapshot', async () => {
    const h = await fresh();
    const spy = jest.spyOn(h.c, 'evaluate');
    expect((await svc(undefined).evaluate(ORDINARY, { market: 'EG' })).effective).toBe(true);
    for (const m of [undefined, 'off', 'shadow', 'authoritative']) {
      if (m) process.env.KIORLY_FLAGS_SNAPSHOT_MODE = m; else delete process.env.KIORLY_FLAGS_SNAPSHOT_MODE;
      expect((await svc(overlayOf(h.c)).evaluate(ORDINARY, { market: 'EG' })).effective).toBe(true);
    }
    expect(spy).not.toHaveBeenCalled();
  });

  it('entitlement and scope reasons are not an operator OFF: the snapshot has no opinion', () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'and';
    for (const reason of ['not_entitled', 'out_of_org_scope', 'default']) {
      expect(snapshotRestriction({ evaluate: () => ({ enabled: false, enforced: true, reason }) }, 'k', {})).toBeNull();
    }
    expect(snapshotRestriction({ evaluate: () => ({ enabled: false, enforced: true, reason: 'global_off' }) }, 'k', {})).toMatchObject({ block: true });
    expect(snapshotRestriction({ evaluate: () => ({ enabled: false, enforced: true, reason: 'local_off' }) }, 'k', {})).toMatchObject({ block: true });
  });

  it('cold policy parsing: closed unless explicitly local', () => {
    expect(snapshotColdPolicy({})).toBe('closed');
    expect(snapshotColdPolicy({ KIORLY_FLAGS_SNAPSHOT_COLD_POLICY: 'garbage' })).toBe('closed');
    expect(snapshotColdPolicy({ KIORLY_FLAGS_SNAPSHOT_COLD_POLICY: ' Local ' })).toBe('local');
  });
});
