import { FLAG_CATALOGUE } from './flag-catalogue';
import { GATE_CATALOGUE } from './gate-catalogue';

// Founder decision 24 Dec 2026 (contracts 2.5.0): the four languages are approved everywhere, so the two language switches are plain Module flags (default ON,
// closable per scope by the founder). Critical-copy review rules live in contracts (DOMAIN_POLICY) and are not touched here.
describe('platform.i18n_fr / platform.i18n_es', () => {
  for (const key of ['platform.i18n_fr', 'platform.i18n_es']) {
    it(`${key} is a Module flag, not launch-locked, with no gate, closable at global, market and org scope`, () => {
      const f = FLAG_CATALOGUE.find((x) => x.key === key)!;
      expect(f).toBeDefined();
      expect(f.class).toBe('MODULE');
      expect(f.launchLocked).toBeFalsy();
      expect(f.gateHint).toBeUndefined();
      expect(f.gateIds ?? []).toEqual([]);
      expect(f.scopes).toEqual(['GLOBAL', 'MARKET', 'ORG']);
      expect(f.dependsOn).toEqual([]);
    });
  }
  it('no gate record or gate assignment still refers to the removed language gate', () => {
    expect(JSON.stringify(GATE_CATALOGUE)).not.toContain('PLATFORM-LANGUAGE-ROLLOUT');
  });
});
