import { FLAG_CATALOGUE } from './flag-catalogue';

/** W517 (D09 wave 6 step P1): the marketplace care-hub calendar kill switch is a catalogued Module flag, default ON by the founder rule. */
describe('kiorly.care_hub_vertical_read_owner', () => {
  it('is a catalogued Kiorly Module flag: no launch lock, no gate, no money path', () => {
    const f = FLAG_CATALOGUE.find((x) => x.key === 'kiorly.care_hub_vertical_read_owner');
    expect(f).toBeDefined();
    expect(f).toMatchObject({ product: 'kiorly', class: 'MODULE', scopes: ['GLOBAL', 'MARKET'], dependsOn: [] });
    expect(f!.launchLocked).toBeFalsy(); expect(f!.gateHint).toBeUndefined(); expect(f!.gateIds ?? []).toEqual([]); expect(f!.moneyPath).toBeFalsy();
    expect(f!.whenOff).toMatch(/care visits are missing/);
    expect(FLAG_CATALOGUE.filter((x) => x.key === f!.key)).toHaveLength(1);
  });
});
