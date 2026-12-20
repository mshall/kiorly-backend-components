/** V5 closure: after the kiorex.* → kiorly.* rename (PR #298) ownership still follows product, every alias resolves, and the product supers own disjoint sets. */
import { FLAG_CATALOGUE, canonicalFlagKey } from './flag-catalogue';
import { flagOwner, ownsFlagProduct, BUSINESS_FLAG_PRODUCTS } from '../auth/internal-roles';

const keys = new Set(FLAG_CATALOGUE.map((f) => f.key));
describe('flag ownership reconciliation', () => {
  it('a contracts key resolves to a catalogue key, and no catalogue key carries the old brand word', () => {
    expect(canonicalFlagKey('kiorex.reviews')).toBe('kiorly.reviews');
    expect([...keys].filter((k) => /kiorex/i.test(k))).toEqual([]);
  });
  it('catalogue keys are unique', () => { expect(keys.size).toBe(FLAG_CATALOGUE.length); });
  it('business console owns exactly the Business products; marketplace the rest; sets are disjoint', () => {
    for (const f of FLAG_CATALOGUE) {
      const biz = BUSINESS_FLAG_PRODUCTS.includes(f.product);
      expect(flagOwner(f.product)).toBe(biz ? 'business' : 'marketplace');
      expect(ownsFlagProduct(['business_super_admin'], f.product)).toBe(biz);
      expect(ownsFlagProduct(['marketplace_super_admin'], f.product)).toBe(!biz);
      expect(ownsFlagProduct(['platform_owner'], f.product)).toBe(true);
    }
  });
  it('tally (informational)', () => {
    const t = { business: 0, marketplace: 0 } as Record<string, number>;
    for (const f of FLAG_CATALOGUE) t[flagOwner(f.product)]++;
    console.log('FLAG_OWNER_TALLY', JSON.stringify({ total: FLAG_CATALOGUE.length, ...t }));
  });
});
