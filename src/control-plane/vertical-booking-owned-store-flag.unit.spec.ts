import { FLAG_CATALOGUE } from './flag-catalogue';

/** W528 (D09 wave 6 step P4): the provider's owned-store switch is a catalogued Module flag, default ON by the founder rule, no lock, no gate, no money path. */
describe('kiorly.vertical_booking_owned_store', () => {
  it('is a catalogued Kiorly Module flag: no launch lock, no gate, no money path', () => {
    const f = FLAG_CATALOGUE.find((x) => x.key === 'kiorly.vertical_booking_owned_store');
    expect(f).toBeDefined();
    expect(f).toMatchObject({ product: 'kiorly', class: 'MODULE', scopes: ['GLOBAL', 'MARKET'], dependsOn: [] });
    expect(f!.launchLocked).toBeFalsy(); expect(f!.gateHint).toBeUndefined(); expect(f!.gateIds ?? []).toEqual([]); expect(f!.moneyPath).toBeFalsy();
    expect(f!.whenOff).toMatch(/Marketplace access path/);
    expect(FLAG_CATALOGUE.filter((x) => x.key === f!.key)).toHaveLength(1);
  });
});
