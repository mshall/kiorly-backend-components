/**
 * Q-397 red-first tests: the two master AI flags are registered in the control-plane catalogue as class AI, launchLocked: true, unlocked only by AI-FOUNDER.
 * Registering them flips no value and records no gate evidence: absent evidence they are AWAITING_GATE (OFF) everywhere.
 */
import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { FLAG_CATALOGUE, KIORLY_OWN_FLAGS, KUXF_KILL_SWITCH_FLAGS, SNAPSHOT_EXTRA_KEYS } from './flag-catalogue';
import { GATE_CATALOGUE, gateById } from './gate-catalogue';
import { planSync } from './flag-definition-sync.core';
import { FlagsService } from './flags.service';
import { snapshotFlagsCodeDefaults } from './snapshot-flags.service';
import { ALL_PRODUCTS, newService, oldService, type DbState, type Row } from './snapshot-flags.testutil';

const KEYS = ['platform.ai_interface', 'platform.ai_external_providers'] as const;
const GATE = 'AI-FOUNDER';

/** The catalogues at kiorly-backend-components main f036d57 (0.92.0, Q-440 G1 adds clinic.direct_site_api_v1 and gate W104-DSITE), before Q-397: a later catalogue change updates these values in the same PR. */
const BASELINE = { flags: 379, flagDigest: '3e27bc9928d9720dd23b1a686512140a60bbd89af570a367508d4f8d6a986d1a', gates: 47, gateDigest: 'ec4d8ab29960abece983d226efa778280c6779eb497353d3f108da1324cf06ae' };
const canon = (v: unknown): unknown => (Array.isArray(v) ? v.map(canon) : v && typeof v === 'object' ? Object.fromEntries(Object.keys(v as object).sort().map((k) => [k, canon((v as Record<string, unknown>)[k])])) : v);
const digest = (rows: readonly object[]): string => createHash('sha256').update(JSON.stringify(canon(rows))).digest('hex');

const CTX = [{}, { market: 'EG' }, { orgId: 'org-a' }, { market: 'EG', orgId: 'org-a' }, { market: 'AE', orgId: 'org-b' }] as const;
const clean = (evidence: DbState['evidence'] = [], values: Row[] = []): DbState => ({ values, evidence, orgCohort: {}, version: 41 });
const entry = (key: string) => FLAG_CATALOGUE.find((d) => d.key === key);
const snapshotFlag = async (state: DbState, product: string, key: string) =>
  ((await oldService(state).snapshot(product)).body.flags as Array<{ key: string; launchLocked: boolean; gateSatisfied: boolean }>).find((f) => f.key === key);

describe('Q-397 flags: platform.ai_interface and platform.ai_external_providers in the control-plane catalogue', () => {
  it.each(KEYS)('%s is one class AI, launch-locked entry with gate AI-FOUNDER and no dependency', (key) => {
    expect(FLAG_CATALOGUE.filter((d) => d.key === key)).toHaveLength(1);
    expect(entry(key)).toMatchObject({ key, product: 'all', class: 'AI', scopes: ['GLOBAL', 'MARKET', 'ORG'], dependsOn: [], launchLocked: true, gateIds: [GATE], description: key });
    expect(entry(key)!.whenOff.trim().length).toBeGreaterThan(0);
    expect(entry(key)!.gateHint).toMatch(/AI-FOUNDER/);
    expect(entry(key)!.moneyPath).toBeFalsy();
    expect(entry(key)!.edition).toBeUndefined();
    expect(entry(key)!.hierarchyScopes).toBeUndefined();
  });

  it('both are strict AI-FOUNDER flags; no other flag names AI-FOUNDER in its own gateIds', () => {
    expect(gateById(GATE)).toBeDefined();
    expect(gateById(GATE)!.approver).toBe('FOUNDER_AFTER_TECHNICAL_REVIEW');
    expect(FLAG_CATALOGUE.filter((d) => (d.gateIds ?? []).includes(GATE)).map((d) => d.key).sort()).toEqual([...KEYS].sort());
  });

  it('neither is a Kiorly-own flag, a KUXF kill switch or an extra snapshot key', () => {
    for (const key of KEYS) {
      expect(entry(key)).toBeDefined();
      expect(KIORLY_OWN_FLAGS).not.toContain(key);
      expect(KUXF_KILL_SWITCH_FLAGS).not.toContain(key);
      for (const keys of Object.values(SNAPSHOT_EXTRA_KEYS)) expect(keys).not.toContain(key);
    }
  });

  it('every class AI flag in the catalogue is launch-locked (no AI flag becomes effective without its gate)', () => {
    for (const d of FLAG_CATALOGUE.filter((f) => f.class === 'AI')) {
      expect([d.key, d.launchLocked]).toEqual([d.key, true]);
    }
    expect(FLAG_CATALOGUE.filter((f) => f.class === 'AI').length).toBeGreaterThanOrEqual(10);
  });
});

describe('Q-397 flags: definitions only, no evidence and no flag value flipped', () => {
  it('the definition sync creates both rows launch-locked with gate AI-FOUNDER (a definition row, never a value or evidence)', () => {
    const plan = planSync(FLAG_CATALOGUE, []);
    for (const key of KEYS) {
      expect(plan.create.find((c) => c.key === key)).toMatchObject({ product: 'all', class: 'AI', launchLocked: true, gateIds: [GATE], scopes: ['GLOBAL', 'MARKET', 'ORG'] });
    }
  });

  it('cold or unmanaged code defaults keep both launch-locked', () => {
    const defaults = snapshotFlagsCodeDefaults() as Record<string, { launchLocked?: boolean }>;
    for (const key of KEYS) expect(defaults[key]).toMatchObject({ launchLocked: true });
  });

  it('the catalogue seed writes definitions only: no flagGateEvidence call and both definitions stay launch-locked', async () => {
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
    for (const key of KEYS) expect(upserts.find((u) => u.create.key === key)?.create).toMatchObject({ launchLocked: true, gateIds: [GATE] });
  });

  it('catalogue is the f036d57 baseline plus exactly these two flags; gate catalogue and every other flag entry are byte-unchanged (digest)', () => {
    expect(FLAG_CATALOGUE.length).toBe(BASELINE.flags + KEYS.length);
    expect(digest(FLAG_CATALOGUE.filter((d) => !(KEYS as readonly string[]).includes(d.key)))).toBe(BASELINE.flagDigest);
    expect(GATE_CATALOGUE.length).toBe(BASELINE.gates);
    expect(digest(GATE_CATALOGUE)).toBe(BASELINE.gateDigest);
  });

  it('no non-spec source, tool or fixture file records evidence for the keys or mentions them outside the catalogue', () => {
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
    for (const key of KEYS) expect(mentioning(key)).toEqual(['src/control-plane/flag-catalogue.ts']);
  });

  it('AI-FOUNDER evidence for another flag never satisfies the new flags (exact flagKey matching)', async () => {
    const state = clean([{ flagKey: 'ai_assistant', gateId: GATE }]);
    for (const key of KEYS) {
      expect(await snapshotFlag(state, 'kiorly', key)).toMatchObject({ key, launchLocked: true, gateSatisfied: false });
      for (const ctx of CTX) expect([key, ctx, await oldService(state).evaluate(key, ctx)]).toEqual([key, ctx, { effective: false, reason: 'AWAITING_GATE', scope: 'GATE' }]);
    }
  });
});

describe('Q-397 flags: default OFF everywhere without AI-FOUNDER evidence', () => {
  it('owner evaluation answers AWAITING_GATE for every context of every product carrying the flags', async () => {
    const svc = oldService(clean());
    for (const key of KEYS) for (const ctx of CTX) expect([key, ctx, await svc.evaluate(key, ctx)]).toEqual([key, ctx, { effective: false, reason: 'AWAITING_GATE', scope: 'GATE' }]);
  });

  it('snapshots carry both launch-locked with gateSatisfied false and empty values', async () => {
    for (const product of ['kiorly', 'kiorly-clinic', 'kiorly-pharmacy']) {
      for (const key of KEYS) {
        expect(await snapshotFlag(clean(), product, key)).toMatchObject({ key, launchLocked: true, gateSatisfied: false, values: { markets: {}, orgs: {} } });
      }
    }
    expect(ALL_PRODUCTS).toContain('kiorly');
  });

  it('a snapshot consumer and a cold consumer without a snapshot both answer effective false', async () => {
    for (const product of ['kiorly', 'kiorly-clinic']) {
      const body = (await oldService(clean()).snapshot(product)).body;
      for (const { svc } of [newService(product, body), newService(product, null)]) {
        for (const key of KEYS) for (const ctx of CTX) expect([product, key, ctx, (await svc.evaluate(key, ctx)).effective]).toEqual([product, key, ctx, false]);
      }
    }
  });

  it('a value row alone never satisfies the gate; AI-FOUNDER evidence only sets gateSatisfied and a normal OFF row still closes the flag', async () => {
    const offRow: Row = { flagKey: KEYS[0], scope: 'GLOBAL', scopeId: '', value: 'OFF', startsAt: null, expiresAt: null };
    expect(await oldService(clean([], [offRow])).evaluate(KEYS[0], { market: 'EG' })).toMatchObject({ effective: false, reason: 'OFF_GLOBAL' });
    const evidence = [{ flagKey: KEYS[0], gateId: GATE }];
    expect(await snapshotFlag(clean(evidence), 'kiorly', KEYS[0])).toMatchObject({ launchLocked: true, gateSatisfied: true });
    expect(await snapshotFlag(clean(evidence, [offRow]), 'kiorly', KEYS[0])).toMatchObject({ launchLocked: true, gateSatisfied: true, values: { global: 'OFF' } });
    expect(await oldService(clean(evidence, [offRow])).evaluate(KEYS[0], { market: 'EG' })).toMatchObject({ effective: false });
  });
});
