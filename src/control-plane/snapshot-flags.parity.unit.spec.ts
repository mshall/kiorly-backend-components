import { CATALOGUE_CODE_DEFAULTS } from '@kiorly/contracts';
import { FLAG_CATALOGUE } from './flag-catalogue';
import type { EvalResult } from './flag-evaluator';
import { ALL_PRODUCTS, CONTEXTS, HOUR, catalogueKeys, fakeDb, newService, oldService, seededState } from './snapshot-flags.testutil';

/**
 * F1 / F2 (AH-C2 Phase B plan section 6): the new read path decides exactly like the old `FlagsService` on a full database.
 * The snapshot is produced by the REAL `FlagsService.snapshot()` over the same fake database, so the wire format is the production one.
 */
const key = (r: EvalResult) => `${r.effective}|${r.reason}|${r.scope ?? ''}|${r.blockedBy ?? ''}`;
/** The decision itself. With cohorts the owner expands a cohort OFF into the member organisations (wire format), so the REASON label can read OFF_ORG for what the owner labels OFF_COHORT; the decision is the same. */
const decision = (r: EvalResult) => String(r.effective);
const SEEDS = [1, 2, 3];
const productOf = (k: string) => FLAG_CATALOGUE.find((d) => d.key === k)!.product;

describe('SnapshotFlagsService parity with FlagsService on a full database', () => {
  it.each([[true, 'effective decision (cohorts on: the reason label may read OFF_ORG for OFF_COHORT)'], [false, 'effective decision AND reason, scope and blockedBy (no cohorts)']])('FRESH, cohorts=%s: 0 differences in the %s over every key of every product snapshot x contexts x 3 seeded states', async (cohorts) => {
    const cmp = cohorts ? decision : key;
    let compared = 0;
    const diffs: string[] = [];
    for (const seed of SEEDS) {
      const state = seededState(seed, 41, { cohorts });
      const old = oldService(state);
      for (const product of ALL_PRODUCTS) {
        const { body } = await oldService(state).snapshot(product);
        const { svc } = newService(product, body);
        for (const f of body.flags) {
          for (const ctx of CONTEXTS) {
            const a = await old.evaluate(f.key, ctx);
            const b = await svc.evaluate(f.key, ctx);
            compared++;
            if (cmp(a) !== cmp(b)) diffs.push(`${product} seed${seed} ${f.key} ${JSON.stringify(ctx)} old=${key(a)} new=${key(b)}`);
          }
        }
      }
    }
    expect(compared).toBeGreaterThan(5000);
    expect(diffs).toEqual([]);
  });

  it('STALE (past the alert age, within the bound): 0 differences', async () => {
    const state = seededState(7, 41, { cohorts: false });
    const old = oldService(state);
    const diffs: string[] = [];
    for (const product of ALL_PRODUCTS) {
      const { body } = await oldService(state).snapshot(product);
      const { svc, clock, consumer } = newService(product, body);
      clock.advance(2 * HOUR); // staleMs 10 min, maxStaleMs 24 h
      expect(consumer.cacheState()).toBe('STALE');
      for (const f of body.flags) for (const ctx of CONTEXTS) {
        const a = await old.evaluate(f.key, ctx);
        const b = await svc.evaluate(f.key, ctx);
        if (key(a) !== key(b)) diffs.push(`${product} ${f.key} ${JSON.stringify(ctx)} old=${key(a)} new=${key(b)}`);
      }
    }
    expect(diffs).toEqual([]);
  });

  it('EXPIRED: never more permissive than the old service; the only differences are launch-locked flags held closed', async () => {
    const state = seededState(9, 41, { cohorts: false });
    const old = oldService(state);
    let held = 0;
    for (const product of ALL_PRODUCTS) {
      const { body } = await oldService(state).snapshot(product);
      const { svc, clock, consumer } = newService(product, body);
      clock.advance(25 * HOUR);
      expect(consumer.cacheState()).toBe('EXPIRED');
      for (const f of body.flags) for (const ctx of CONTEXTS) {
        const a = await old.evaluate(f.key, ctx);
        const b = await svc.evaluate(f.key, ctx);
        if (key(a) === key(b)) continue;
        expect(b.effective).toBe(false); // restriction only
        expect(a.effective).toBe(true);
        expect(f.launchLocked).toBe(true); // ordinary flags keep their last values
        held++;
      }
    }
    expect(held).toBeGreaterThan(0); // the fixture does exercise the hold
  });

  it('COLD: equals the old service on a database with no overrides and no gate evidence (ordinary ON, launch-locked closed), for every catalogue key', async () => {
    const old = oldService({ values: [], evidence: [], orgCohort: {}, version: 1 });
    const { svc, consumer } = newService('kiorly', null);
    expect(consumer.cacheState()).toBe('COLD');
    const diffs: string[] = [];
    let on = 0;
    let closed = 0;
    for (const d of catalogueKeys()) for (const ctx of [{}, { market: 'EG' }]) {
      const a = await old.evaluate(d.key, ctx);
      const b = await svc.evaluate(d.key, ctx);
      if (a.effective !== b.effective) diffs.push(`${d.key} ${JSON.stringify(ctx)} old=${key(a)} new=${key(b)}`);
      if (b.effective) on++; else closed++;
    }
    // The two catalogues (this package's and the contracts one) may disagree on a lock. The code defaults close a key when EITHER says locked, so a cold answer can be
    // stricter than the old service, never more permissive. The set of such keys is derived here, so a new disagreement is named by this test rather than hidden.
    const contractLocked = new Set(Object.entries(CATALOGUE_CODE_DEFAULTS).filter(([, v]) => v.launchLocked).map(([k]) => k));
    const stricter = catalogueKeys().filter((d) => contractLocked.has(d.key) && !d.launchLocked && d.class !== 'LAUNCH_LOCKED').map((d) => d.key);
    expect(diffs.map((x) => x.split(' ')[0]).filter((k, i, a) => a.indexOf(k) === i).sort()).toEqual(stricter.filter((k) => diffs.some((x) => x.startsWith(k + ' '))).sort());
    for (const x of diffs) expect(x).toMatch(/old=true\|ON\|\| new=false/); // restriction only
    expect(diffs.length).toBeLessThanOrEqual(stricter.length * 2);
    // F2: the counts do not move. Closed = every launch-locked key (and what depends on one); ON = the rest.
    const locked = catalogueKeys().filter((d) => d.launchLocked || d.class === 'LAUNCH_LOCKED').length;
    expect(closed).toBeGreaterThanOrEqual(locked);
    expect(on + closed).toBe(catalogueKeys().length * 2);
  });

  it('UNMANAGED (no control plane configured, no snapshot): the same cold defaults, and an unknown key is closed', async () => {
    const { svc, consumer } = newService('kiorly', null, { controlPlaneUrl: null });
    expect(consumer.cacheState()).toBe('UNMANAGED');
    const ordinary = catalogueKeys().find((d) => !d.launchLocked && d.class !== 'LAUNCH_LOCKED' && !d.dependsOn.length)!;
    const locked = catalogueKeys().find((d) => d.launchLocked)!;
    expect((await svc.evaluate(ordinary.key)).effective).toBe(true);
    expect((await svc.evaluate(locked.key)).effective).toBe(false);
    expect((await svc.evaluate('not.in.any.catalogue')).effective).toBe(false);
  });

  it('a key outside the product snapshot answers its code default: launch-locked keys of other products stay closed even with gate evidence at the owner', async () => {
    const state = seededState(11);
    const { body } = await oldService(state).snapshot('kiorly');
    const { svc } = newService('kiorly', body);
    const inSnap = new Set(body.flags.map((f: { key: string }) => f.key));
    const outside = catalogueKeys().filter((d) => !inSnap.has(d.key));
    expect(outside.length).toBeGreaterThan(0);
    for (const d of outside.filter((x) => x.launchLocked)) expect((await svc.evaluate(d.key, { market: 'EG' })).effective).toBe(false);
    // ordinary = not locked, no dependency, no organisation scope (an org-scoped flag needs the organisation, as on the old service), not locked by the contracts catalogue either
    for (const d of outside.filter((x) => !x.launchLocked && x.class !== 'LAUNCH_LOCKED' && !x.dependsOn.length && !CATALOGUE_CODE_DEFAULTS[x.key]?.orgScope && !CATALOGUE_CODE_DEFAULTS[x.key]?.launchLocked)) expect((await svc.evaluate(d.key, { market: 'EG' })).effective).toBe(true);
    expect(productOf(outside[0].key)).not.toBe('kiorly');
  });

  it('assertEnabled throws the same FEATURE_DISABLED body as the old service', async () => {
    const state = seededState(5);
    const old = oldService(state);
    const { body } = await oldService(state).snapshot('kiorly');
    const { svc } = newService('kiorly', body);
    const off = body.flags.find((f: any) => f.values.global === 'OFF' && !f.dependsOn.length);
    if (!off) throw new Error('fixture lacks a global OFF flag');
    const grab = async (s: { assertEnabled(k: string, c?: object): Promise<void> }) => s.assertEnabled(off.key).then(() => null, (e) => ({ status: e.getStatus(), body: e.getResponse() }));
    expect(await grab(svc)).toEqual(await grab(old));
    expect(await grab(svc)).toMatchObject({ status: 403, body: { code: 'FEATURE_DISABLED', key: off.key, scope: 'GLOBAL' } });
  });

  it('currentVersion is the verified snapshot version; 0 while COLD', async () => {
    const state = seededState(5, 77);
    const { body } = await oldService(state).snapshot('kiorly');
    expect(await newService('kiorly', body).svc.currentVersion()).toBe(77);
    expect(await newService('kiorly', null).svc.currentVersion()).toBe(0);
  });

  it('the database fixture is read, never written, by the old snapshot path (sanity of the fake)', async () => {
    const db = fakeDb(seededState(1));
    await new (oldService(seededState(1)).constructor as any)(db.prisma, { enqueue: jest.fn() }).snapshot('kiorly');
    expect(db.writes).toEqual([]);
  });
});
