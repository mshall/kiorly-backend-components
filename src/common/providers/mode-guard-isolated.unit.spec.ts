import { realModeDecision, setApprovedModesSource } from './mode-guard';

describe('isolated deployment modes close every real-mode provider (messaging, push, payments)', () => {
  afterEach(() => setApprovedModesSource(null));
  it('INVESTOR_DEMO and INTERNAL_TEST refuse real mode even when approved or exempt', () => {
    setApprovedModesSource(() => ({ WHATSAPP: 'real', PSP_CARD: 'real' }));
    for (const m of ['INVESTOR_DEMO', 'internal-test', 'typo']) {
      expect(realModeDecision('WHATSAPP', { KIORLY_DEPLOYMENT_MODE: m }).allowed).toBe(false);
      expect(realModeDecision('PSP_CARD', { KIORLY_DEPLOYMENT_MODE: m, INTEGRATION_MODES_EXEMPT: 'true', NODE_ENV: 'development' }).allowed).toBe(false);
    }
  });
  it('unset or LIVE keeps the existing approval logic', () => {
    setApprovedModesSource(() => ({ WHATSAPP: 'real' }));
    expect(realModeDecision('WHATSAPP', {}).allowed).toBe(true);
    expect(realModeDecision('WHATSAPP', { KIORLY_DEPLOYMENT_MODE: 'LIVE' }).allowed).toBe(true);
    expect(realModeDecision('SMS', { KIORLY_DEPLOYMENT_MODE: 'LIVE' }).allowed).toBe(false);
  });
});
