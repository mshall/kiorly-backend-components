/**
 * W688: keys the Marketplace reads that belong to other products ride in the `kiorly` snapshot (`SNAPSHOT_EXTRA_KEYS`). Pure addition: no product, default, class or
 * gate of any definition changes, and no other product's snapshot changes.
 */
import { FLAG_CATALOGUE, KIORLY_OWN_FLAGS, KUXF_KILL_SWITCH_FLAGS, PRODUCTS, SNAPSHOT_EXTRA_KEYS } from './flag-catalogue';
import { CONTEXTS, ALL_PRODUCTS, newService, oldService, seededState, type DbState } from './snapshot-flags.testutil';

const EXTRA = SNAPSHOT_EXTRA_KEYS.kiorly;
const keysOf = async (state: DbState, product: string): Promise<string[]> => ((await oldService(state).snapshot(product)).body.flags as Array<{ key: string }>).map((f) => f.key);
const byKey = new Map(FLAG_CATALOGUE.map((d) => [d.key, d]));
/** The pre-W688 rule: own product, `all`, the clinic edition rule, plus dependencies. */
function oldRuleKeys(product: string): string[] {
  const inc = new Set<string>();
  const visit = (k: string): void => { if (inc.has(k) || !byKey.has(k)) return; inc.add(k); byKey.get(k)!.dependsOn.forEach(visit); };
  FLAG_CATALOGUE.filter((d) => !d.key.includes('<') && (d.product === product || d.product === 'all' || (product === 'kiorly-clinic' && (d.product === 'kiorly-nurse' || d.product === 'kiorly-dental')))).forEach((d) => visit(d.key));
  return [...inc].sort();
}

describe('SNAPSHOT_EXTRA_KEYS', () => {
  const state = seededState(7);
  it('names real catalogue keys, only for the kiorly product, and none is a market key', () => {
    expect(Object.keys(SNAPSHOT_EXTRA_KEYS)).toEqual(['kiorly']);
    for (const k of EXTRA) expect(byKey.has(k)).toBe(true);
  });
  it('the kiorly snapshot carries exactly the old key set plus the extra keys and their dependencies', async () => {
    const got = await keysOf(state, 'kiorly');
    const want = new Set(oldRuleKeys('kiorly'));
    const add = (k: string): void => { if (want.has(k) || !byKey.has(k)) return; want.add(k); byKey.get(k)!.dependsOn.forEach(add); };
    EXTRA.forEach(add);
    expect(got).toEqual([...want].sort());
    for (const k of EXTRA) expect(got).toContain(k);
  });
  it('HARD-CODED: the kiorly snapshot contains exactly these five extra keys (removing one from the constant must fail), and no other extra key appears', async () => {
    const FIVE = ['clinic.kiorly_listing', 'clinic.record_share_patient_app', 'nurse.care_plans', 'dental.marketplace', 'dental.patient_app'];
    expect([...EXTRA].sort()).toEqual([...FIVE].sort());
    const got = await keysOf(state, 'kiorly');
    for (const k of FIVE) expect(got).toContain(k);
    const allowed = new Set(oldRuleKeys('kiorly'));
    const add = (k: string): void => { if (allowed.has(k) || !byKey.has(k)) return; allowed.add(k); byKey.get(k)!.dependsOn.forEach(add); };
    FIVE.forEach(add);
    expect(got.filter((k) => !allowed.has(k))).toEqual([]);
    expect(got.sort()).toEqual([...allowed].sort());
  });
  it.each(ALL_PRODUCTS.filter((p) => p !== 'kiorly'))('the %s snapshot is unchanged', async (product) => {
    expect(await keysOf(state, product)).toEqual(oldRuleKeys(product).filter((k) => !k.includes('<')));
  });
  it('every key of the effective-flags list (Kiorly own and kill switches) is in the kiorly snapshot', async () => {
    const got = new Set(await keysOf(state, 'kiorly'));
    for (const k of [...KIORLY_OWN_FLAGS, ...KUXF_KILL_SWITCH_FLAGS]) expect(got.has(k)).toBe(true);
  });
  it('definitions are untouched: the extra keys keep their own product, class and launch lock', () => {
    expect(byKey.get('clinic.kiorly_listing')!.product).toBe('kiorly-clinic');
    expect(byKey.get('clinic.record_share_patient_app')!.class).not.toBe('LAUNCH_LOCKED');
    for (const k of ['nurse.care_plans', 'dental.marketplace', 'dental.patient_app']) expect(byKey.get(k)!.class).toBe('LAUNCH_LOCKED');
    expect(PRODUCTS).toContain('kiorly-clinic');
  });
  it('an owner OFF on an extra key is now visible to the snapshot path, and a recorded gate opens a locked one: same decision as the owner', async () => {
    const withOffs: DbState = { ...state, values: [...state.values, { flagKey: 'clinic.kiorly_listing', scope: 'GLOBAL', scopeId: '', value: 'OFF', startsAt: null, expiresAt: null }, { flagKey: 'clinic.record_share_patient_app', scope: 'GLOBAL', scopeId: '', value: 'OFF', startsAt: null, expiresAt: null }] };
    const owner = oldService(withOffs);
    const { body } = await owner.snapshot('kiorly');
    const { svc } = newService('kiorly', body);
    for (const key of EXTRA) for (const ctx of CONTEXTS) expect([key, (await svc.evaluate(key, ctx)).effective]).toEqual([key, (await owner.evaluate(key, ctx)).effective]);
    expect((await svc.evaluate('clinic.kiorly_listing', { market: 'EG' })).effective).toBe(false);
    expect((await svc.evaluate('clinic.record_share_patient_app', { market: 'EG' })).effective).toBe(false);
  });
});
