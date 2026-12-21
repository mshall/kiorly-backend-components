import { explainEffectiveAccess } from './explain-effective-access';

describe('explainEffectiveAccess', () => {
  it('attributes Marketplace vs Business workspaces to distinct roles (no Cartesian story)', () => {
    const x = explainEffectiveAccess(['ops_admin', 'kiorly_finance'], { CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'false' });
    const m = x.workspaces.find((w) => w.workspace === 'marketplace')!;
    const b = x.workspaces.find((w) => w.workspace === 'business')!;
    const g = x.workspaces.find((w) => w.workspace === 'global')!;
    expect(m.granted).toBe(true);
    expect(m.viaRoles).toEqual(['ops_admin']);
    expect(m.viaLegacyBroadException).toBe(false);
    expect(b.granted).toBe(true);
    expect(b.viaRoles).toEqual(['kiorly_finance']);
    expect(g.granted).toBe(false);
    expect(x.answers.whyWorkspaces.some((s) => /marketplace: productScope from ops_admin/.test(s))).toBe(true);
    expect(x.answers.whyWorkspaces.some((s) => /business: productScope from kiorly_finance/.test(s))).toBe(true);
  });

  it('flags legacy broad exception when it is the only reason for cross-workspace access', () => {
    const x = explainEffectiveAccess(['ops_admin'], { CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'true' });
    const biz = x.workspaces.find((w) => w.workspace === 'business')!;
    expect(biz.granted).toBe(true);
    expect(biz.viaLegacyBroadException).toBe(true);
    expect(biz.viaRoles).toEqual([]);
    expect(x.legacyBroad.enabled).toBe(true);
    expect(x.legacyBroad.matchingRoles).toEqual(['ops_admin']);
    expect(x.answers.whyWorkspaces.some((s) => /NX-CC-LEGACY-BROAD-WORKSPACE/.test(s))).toBe(true);
  });

  it('lists step-up roles for KA-10 departments', () => {
    const x = explainEffectiveAccess(['finance', 'marketing']);
    expect(x.stepUpRoles).toContain('finance');
    expect(x.stepUpRoles).not.toContain('marketing');
    expect(x.answers.whyStepUp.some((s) => /^finance:/.test(s))).toBe(true);
  });
});
