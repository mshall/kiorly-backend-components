/**
 * Q-440 G1 (S11 direct provider-site API, TEST plan section 5): `clinic.direct_site_api_v1` is a catalogued, launch-locked Clinic flag whose only gate is
 * `W104-DSITE`. Registering it must not make it effective anywhere: it stays OFF until a human super admin records W104-DSITE evidence on one environment's
 * control plane (Control Center, MFA step-up). Nothing here records evidence; the in-memory evidence rows below are unit-test state, never a seed.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FLAG_CATALOGUE, KIORLY_OWN_FLAGS, KUXF_KILL_SWITCH_FLAGS, SNAPSHOT_EXTRA_KEYS } from './flag-catalogue';
import { GATE_CATALOGUE, effectiveGateIds, gateById } from './gate-catalogue';
import { planSync } from './flag-definition-sync.core';
import { DEV_GATE_PREFIX, FlagsService } from './flags.service';
import { snapshotFlagsCodeDefaults } from './snapshot-flags.service';
import { ALL_PRODUCTS, newService, oldService, type DbState, type Row } from './snapshot-flags.testutil';

const KEY = 'clinic.direct_site_api_v1';
const GATE = 'W104-DSITE';
/** Same text as the Clinic registry (`apps/api/src/feature-flags/feature-flag-keys.ts`), so the contracts entry of G3 can match it. */
const WHEN_OFF = 'Every /direct/v1 route answers 403 FEATURE_DISABLED; /marketplace/v1 is unchanged';
const GATE_TEXT = 'Security approval (W104, founder decision 5): the first DIRECT_SITE client, its per-client secret and its clinic allowlist are reviewed and recorded in the control plane before any organisation is enabled';

/** The catalogues at kiorly-backend-components main 4a3a3a0, before G1: a later catalogue change updates these four values in the same PR. */
/** Q-397 adds the two platform.ai_* flags (no gate): they are excluded from the digest and counted in the length. */
const AI_KEYS = ['platform.ai_interface', 'platform.ai_external_providers'];
const BASELINE = { flags: 378, flagDigest: '43e4a918af0247b05c8c09c89d22771883fa53524f194031e0c706a592459e28', gates: 46, gateDigest: '37d82235d58b1e6544c74e98b07c4cf3fa09c35da70c006650a6646e80a899de' };
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v);
const digest = (rows: readonly object[]): string => createHash('sha256').update(JSON.stringify(canon(rows))).digest('hex');

const CTX = [{}, { market: 'EG' }, { orgId: 'org-a' }, { market: 'EG', orgId: 'org-a' }, { market: 'SA', orgId: 'org-b' }] as const;
const clean = (evidence: DbState['evidence'] = [], values: Row[] = []): DbState => ({ values, evidence, orgCohort: {}, version: 41 });
const off = (scope: string, scopeId: string): Row => ({ flagKey: KEY, scope, scopeId, value: 'OFF', startsAt: null, expiresAt: null });
const entry = () => FLAG_CATALOGUE.find((d) => d.key === KEY);
const snapshotFlag = async (state: DbState, product = 'kiorly-clinic') => ((await oldService(state).snapshot(product)).body.flags as Array<{ key: string; launchLocked: boolean; gateSatisfied: boolean }>).find((f) => f.key === KEY);

describe('Q-440 G1: clinic.direct_site_api_v1 in the control-plane catalogue', () => {
  it('is one launch-locked Clinic entry: scopes global, market, org; no dependency; strict gate W104-DSITE; Clinic whenOff and gate text', () => {
    expect(FLAG_CATALOGUE.filter((d) => d.key === KEY)).toHaveLength(1);
    expect(entry()).toMatchObject({ product: 'kiorly-clinic', class: 'LAUNCH_LOCKED', scopes: ['GLOBAL', 'MARKET', 'ORG'], dependsOn: [], launchLocked: true, gateIds: [GATE], whenOff: WHEN_OFF, gateHint: GATE_TEXT });
    expect(entry()!.moneyPath).toBeFalsy();
    expect(entry()!.edition).toBeUndefined();
    expect(entry()!.hierarchyScopes).toBeUndefined();
  });

  it('is not served as a Marketplace-own flag, a kill switch or an extra snapshot key', () => {
    expect(entry()).toBeDefined();
    expect(KIORLY_OWN_FLAGS).not.toContain(KEY);
    expect(KUXF_KILL_SWITCH_FLAGS).not.toContain(KEY);
    for (const keys of Object.values(SNAPSHOT_EXTRA_KEYS)) expect(keys).not.toContain(KEY);
  });

  it('the definition sync creates the row launch-locked with gate W104-DSITE (a definition row, never a value or evidence)', () => {
    const plan = planSync(FLAG_CATALOGUE, []);
    expect(plan.create.find((c) => c.key === KEY)).toMatchObject({ product: 'kiorly-clinic', class: 'LAUNCH_LOCKED', launchLocked: true, gateIds: [GATE], scopes: ['GLOBAL', 'MARKET', 'ORG'] });
  });

  it('cold or unmanaged code defaults keep it launch-locked', () => {
    expect((snapshotFlagsCodeDefaults() as Record<string, { launchLocked?: boolean }>)[KEY]).toMatchObject({ launchLocked: true });
  });
});

describe('Q-440 G1: gate W104-DSITE in the launch-gate registry', () => {
  it('is defined once with English and Arabic text, approved by the founder after a technical (security) review', () => {
    expect(GATE_CATALOGUE.filter((g) => g.id === GATE)).toHaveLength(1);
    const g = gateById(GATE)!;
    expect(g).toBeDefined();
    expect(g.approver).toBe('FOUNDER_AFTER_TECHNICAL_REVIEW');
    for (const f of ['nameEn', 'descriptionEn', 'requirementEn', 'whyEn'] as const) expect(g[f].trim().length).toBeGreaterThan(0);
    for (const f of ['nameAr', 'descriptionAr', 'requirementAr', 'whyAr'] as const) expect(g[f]).toMatch(/[\u0600-\u06FF]/);
    expect(g.descriptionEn).toMatch(/DIRECT_SITE/);
  });

  it('unlocks exactly this flag, and the flag shows exactly this gate', () => {
    expect(effectiveGateIds(KEY, entry()?.gateIds)).toEqual([GATE]);
    expect(FLAG_CATALOGUE.filter((d) => effectiveGateIds(d.key, d.gateIds).includes(GATE)).map((d) => d.key)).toEqual([KEY]);
  });
});

describe('Q-440 G1: additive only', () => {
  it('flag catalogue is the baseline plus one entry, gate registry the baseline plus one gate; no other entry changed', () => {
    expect(FLAG_CATALOGUE.length).toBe(BASELINE.flags + 1 + AI_KEYS.length);
    expect(GATE_CATALOGUE.length).toBe(BASELINE.gates + 1);
    expect(digest(FLAG_CATALOGUE.filter((d) => d.key !== KEY && !AI_KEYS.includes(d.key)))).toBe(BASELINE.flagDigest);
    expect(digest(GATE_CATALOGUE.filter((g) => g.id !== GATE))).toBe(BASELINE.gateDigest);
  });
});

describe('Q-440 G1: OFF everywhere without W104-DSITE evidence', () => {
  it('owner evaluation: every context answers AWAITING_GATE', async () => {
    const svc = oldService(clean());
    for (const ctx of CTX) expect([ctx, await svc.evaluate(KEY, ctx)]).toEqual([ctx, { effective: false, reason: 'AWAITING_GATE', scope: 'GATE' }]);
  });

  it('owner guard answers 403 FEATURE_DISABLED with the key and scope', async () => {
    const err = await oldService(clean()).assertEnabled(KEY, { market: 'EG', orgId: 'org-a' }).then(() => null, (e: unknown) => e as { getStatus(): number; getResponse(): Record<string, unknown> });
    expect(err).not.toBeNull();
    expect(err!.getStatus()).toBe(403);
    expect(err!.getResponse()).toMatchObject({ code: 'FEATURE_DISABLED', key: KEY, scope: 'GATE' });
  });

  it('the kiorly-clinic snapshot carries it launch-locked with gateSatisfied false; no other product snapshot carries it', async () => {
    expect(await snapshotFlag(clean())).toMatchObject({ key: KEY, launchLocked: true, gateSatisfied: false, values: { markets: {}, orgs: {} } });
    for (const p of ALL_PRODUCTS.filter((x) => x !== 'kiorly-clinic')) expect([p, await snapshotFlag(clean(), p)]).toEqual([p, undefined]);
  });

  it('a snapshot consumer of that snapshot, and a cold consumer with no snapshot, answer 403 FEATURE_DISABLED', async () => {
    const { body } = await oldService(clean()).snapshot('kiorly-clinic');
    for (const { svc } of [newService('kiorly-clinic', body), newService('kiorly-clinic', null)]) {
      for (const ctx of CTX) expect((await svc.evaluate(KEY, ctx)).effective).toBe(false);
      await expect(svc.assertEnabled(KEY, { orgId: 'org-a' })).rejects.toMatchObject({ response: { code: 'FEATURE_DISABLED', key: KEY } });
    }
  });
});

describe('Q-440 G1: seed or fixture data can never satisfy W104-DSITE', () => {
  it('the catalogue seed writes definitions only: no gate evidence, and the definition is launch-locked', async () => {
    const calls: string[] = [];
    const upserts: Array<{ create: { key: string; launchLocked: boolean; gateIds: string[] } }> = [];
    const prisma = {
      flagDefinition: { upsert: jest.fn(async (a: { create: { key: string; launchLocked: boolean; gateIds: string[] } }) => { calls.push('flagDefinition.upsert'); upserts.push(a); return a; }) },
      controlState: { upsert: jest.fn(async () => { calls.push('controlState.upsert'); return { version: 1 }; }) },
      productRegistration: { upsert: jest.fn(async () => { calls.push('productRegistration.upsert'); return {}; }) },
      flagGateEvidence: { upsert: jest.fn(async () => { calls.push('flagGateEvidence.upsert'); }), create: jest.fn(async () => { calls.push('flagGateEvidence.create'); }), createMany: jest.fn(async () => { calls.push('flagGateEvidence.createMany'); }) },
    };
    await new FlagsService(prisma as never, { enqueue: jest.fn() } as never).seed({ devKeys: true });
    expect(calls.filter((c) => c.startsWith('flagGateEvidence'))).toEqual([]);
    expect(upserts.find((u) => u.create.key === KEY)?.create).toMatchObject({ launchLocked: true, gateIds: [GATE] });
  });

  it.each(['DEV-TEST-FIXTURE-NOT-A-REAL-GATE', 'GATE-X', 'MARKET-PACK-CERT', 'PASSPORT_SCALE_01', 'FOUNDER-CLINIC-MOD'])('evidence under another gate id (%s) leaves it OFF', async (gateId) => {
    const state = clean([{ flagKey: KEY, gateId }]);
    expect(await snapshotFlag(state)).toMatchObject({ launchLocked: true, gateSatisfied: false });
    for (const ctx of CTX) expect((await oldService(state).evaluate(KEY, ctx)).effective).toBe(false);
  });

  describe('recordGate (the human Control Center route)', () => {
    const setup = () => {
      const evidence: unknown[] = [];
      const prisma = {
        flagDefinition: { findUnique: jest.fn(async () => null) },
        flagGateEvidence: { upsert: jest.fn(async (a: unknown) => { evidence.push(a); }) },
        flagAudit: { create: jest.fn(async () => undefined) },
        controlState: { upsert: jest.fn(async () => ({ version: 9 })) },
        productRegistration: { findMany: jest.fn(async () => []) },
      };
      const svc = new FlagsService(prisma as never, { enqueue: jest.fn() } as never);
      const d = entry();
      (svc as unknown as { load: () => Promise<unknown> }).load = async () => ({ defs: new Map(d ? [[KEY, { key: d.key, product: d.product, launchLocked: !!d.launchLocked, gateIds: [...(d.gateIds ?? [])] }]] : []) });
      return { svc, evidence };
    };
    const ev = (gateId: string) => ({ gateId, approver: 'Unit Test', approvedOn: new Date('2026-12-28'), documentUrl: 'https://example.test/review.pdf' });

    it('refuses any gate id other than W104-DSITE and writes nothing', async () => {
      const { svc, evidence } = setup();
      for (const g of ['GATE-X', 'MARKET-PACK-CERT', 'PASSPORT_SCALE_01', 'DEV-TEST-FIXTURE-NOT-A-REAL-GATE']) {
        await expect(svc.recordGate('sub_test', KEY, ev(g))).rejects.toMatchObject({ response: { code: 'GATE_ID_NOT_REQUIRED', required: [GATE] } });
      }
      expect(evidence).toEqual([]);
    });

    it('refuses DEV-ONLY evidence for W104-DSITE in production and writes nothing', async () => {
      const prev = process.env.NODE_ENV;
      process.env.NODE_ENV = 'production';
      try {
        const { svc, evidence } = setup();
        await expect(svc.recordGate('sub_test', KEY, ev(`${DEV_GATE_PREFIX}${GATE}`))).rejects.toMatchObject({ response: { code: 'DEV_GATE_IN_PRODUCTION' } });
        expect(evidence).toEqual([]);
      } finally {
        process.env.NODE_ENV = prev;
      }
    });
  });

  it('no source, tool or fixture file records evidence for it: the key and gate appear only in the two catalogues (and a client comment)', () => {
    const root = join(__dirname, '..', '..');
    const files: string[] = [];
    const walk = (dir: string): void => {
      for (const n of readdirSync(dir)) {
        const p = join(dir, n);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|mjs|js|json|sql)$/.test(n) && !/\.spec\.ts$/.test(n) && !/\.testutil\.ts$/.test(n)) files.push(p);
      }
    };
    for (const d of ['src', 'tools', 'test-fixtures']) walk(join(root, d));
    const mentioning = (s: string) => files.filter((f) => readFileSync(f, 'utf8').includes(s)).map((f) => relative(root, f)).sort();
    expect(mentioning(GATE)).toEqual(['src/control-plane/flag-catalogue.ts', 'src/control-plane/gate-catalogue.ts']);
    expect(mentioning(KEY)).toEqual(['src/control-plane/flag-catalogue.ts', 'src/kiorly-link/kiorly.client.ts']);
  });
});

describe('Q-440 G1: with W104-DSITE evidence (recorded by a human on one environment) the normal OFF rules still apply', () => {
  const gated = (values: Row[] = []) => clean([{ flagKey: KEY, gateId: GATE }], values);

  it('the snapshot says gateSatisfied true and the owner answers ON', async () => {
    expect(await snapshotFlag(gated())).toMatchObject({ launchLocked: true, gateSatisfied: true });
    expect(await oldService(gated()).evaluate(KEY, { market: 'EG', orgId: 'org-a' })).toEqual({ effective: true, reason: 'ON' });
  });

  it('an organisation OFF answers 403 scope ORG for that organisation only; a global OFF closes every context; the consumer agrees with the owner', async () => {
    const state = gated([off('ORG', 'org-b')]);
    const owner = oldService(state);
    expect(await owner.evaluate(KEY, { market: 'EG', orgId: 'org-b' })).toMatchObject({ effective: false, scope: 'ORG' });
    expect((await owner.evaluate(KEY, { market: 'EG', orgId: 'org-a' })).effective).toBe(true);
    const { svc } = newService('kiorly-clinic', (await owner.snapshot('kiorly-clinic')).body);
    for (const ctx of CTX) expect([ctx, (await svc.evaluate(KEY, ctx)).effective]).toEqual([ctx, (await owner.evaluate(KEY, ctx)).effective]);
    const closed = oldService(gated([off('GLOBAL', '')]));
    for (const ctx of CTX) expect((await closed.evaluate(KEY, ctx)).effective).toBe(false);
  });
});
