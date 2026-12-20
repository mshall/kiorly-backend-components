import {
  EG_MARKETPLACE_DRAFTS,
  EGP,
  calculateMarketplaceCommission,
  mxAmountMinor,
  mxRuleProblems,
  packageCapReady,
  pickMxRule,
  type MxRuleRow,
} from './marketplace-commission';

const at = new Date('2026-12-08T12:00:00.000Z');

function activeFromDrafts(overrides: Array<Partial<MxRuleRow> & { ruleKey: string }> = []): MxRuleRow[] {
  const byKey = new Map<string, MxRuleRow>(EG_MARKETPLACE_DRAFTS.map((d, i) => [d.ruleKey, {
    id: `mcr_${i}`,
    version: 1,
    status: 'ACTIVE',
    scope: 'MARKET',
    scopeRef: null,
    ruleKey: d.ruleKey,
    market: d.market,
    service: d.service,
    bookingSource: d.bookingSource,
    visitKind: d.visitKind,
    percentBps: d.percentBps,
    capMinor: d.capMinor,
    requiresPackageCap: d.requiresPackageCap,
    eligibilityNote: d.eligibilityNote,
    effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
    effectiveTo: null,
  }]));
  for (const o of overrides) {
    const base = byKey.get(o.ruleKey);
    if (base) byKey.set(o.ruleKey, { ...base, ...o });
    else byKey.set(o.ruleKey, {
      id: `mcr_x_${o.ruleKey}`,
      version: 1,
      status: 'ACTIVE',
      scope: 'MARKET',
      scopeRef: null,
      market: 'EG',
      service: 'CLINIC_IN_PERSON',
      bookingSource: 'KIOR\u0045X_MARKETPLACE',
      visitKind: 'ANY',
      percentBps: 0,
      capMinor: null,
      requiresPackageCap: false,
      eligibilityNote: '',
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'),
      effectiveTo: null,
      ...o,
    });
  }
  return [...byKey.values()];
}

describe('marketplace commission pure rules', () => {
  it('seed drafts validate and cover the Egypt launch table', () => {
    expect(EG_MARKETPLACE_DRAFTS.length).toBeGreaterThanOrEqual(8);
    for (const d of EG_MARKETPLACE_DRAFTS) expect(mxRuleProblems(d)).toEqual([]);
  });

  it('EGP 600 first clinic visit accrues EGP 90', () => {
    const rows = activeFromDrafts();
    const r = calculateMarketplaceCommission(rows, {
      market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIOR\u0045X_MARKETPLACE',
      patientKnownToFacility: false, collectedServiceMinor: EGP(600), event: 'COMPLETED_PAID', at,
    });
    expect(r.commissionMinor).toBe(EGP(90));
    expect(r.reason).toBe('MATCHED');
    expect(r.ruleVersion).toBe(1);
  });

  it('EGP 1,500 first clinic visit is capped at EGP 150', () => {
    const rows = activeFromDrafts();
    const r = calculateMarketplaceCommission(rows, {
      market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIOR\u0045X_MARKETPLACE',
      patientKnownToFacility: false, collectedServiceMinor: EGP(1500), event: 'COMPLETED_PAID', at,
    });
    expect(mxAmountMinor(EGP(1500), 1500, EGP(150))).toBe(EGP(150));
    expect(r.commissionMinor).toBe(EGP(150));
  });

  it('repeat visit, direct Kiorly booking, and no-show accrue EGP 0', () => {
    const rows = activeFromDrafts();
    const base = { market: 'EG' as const, service: 'CLINIC_IN_PERSON' as const, collectedServiceMinor: EGP(600), at };
    expect(calculateMarketplaceCommission(rows, { ...base, bookingSource: 'KIOR\u0045X_MARKETPLACE', patientKnownToFacility: true, event: 'COMPLETED_PAID' }).commissionMinor).toBe(0);
    expect(calculateMarketplaceCommission(rows, { ...base, bookingSource: 'KIORLY_DIRECT', patientKnownToFacility: false, event: 'COMPLETED_PAID' }).commissionMinor).toBe(0);
    expect(calculateMarketplaceCommission(rows, { ...base, bookingSource: 'KIOR\u0045X_MARKETPLACE', patientKnownToFacility: false, event: 'NO_SHOW' }).commissionMinor).toBe(0);
  });

  it('lab/rad without package cap does not accrue; with package override it does', () => {
    const market = activeFromDrafts();
    const bare = calculateMarketplaceCommission(market, {
      market: 'EG', service: 'LAB_RADIOLOGY', bookingSource: 'KIOR\u0045X_MARKETPLACE',
      patientKnownToFacility: false, collectedServiceMinor: EGP(1000), event: 'COMPLETED_PAID', at, packageRef: 'pkg_ct',
    });
    expect(bare.reason).toBe('PACKAGE_CAP_REQUIRED');
    expect(bare.commissionMinor).toBe(0);

    const withPkg: MxRuleRow = {
      id: 'mcr_pkg', version: 1, status: 'ACTIVE', scope: 'PACKAGE', scopeRef: 'pkg_ct',
      ruleKey: 'EG:LAB_RADIOLOGY:pkg_ct', market: 'EG', service: 'LAB_RADIOLOGY',
      bookingSource: 'KIOR\u0045X_MARKETPLACE', visitKind: 'ANY', percentBps: 800, capMinor: EGP(200),
      requiresPackageCap: true, eligibilityNote: 'pilot package cap',
      effectiveFrom: new Date('2026-01-01T00:00:00.000Z'), effectiveTo: null,
    };
    const rows = [...market, withPkg];
    expect(packageCapReady(withPkg, rows, { market: 'EG', service: 'LAB_RADIOLOGY', bookingSource: 'KIOR\u0045X_MARKETPLACE', patientKnownToFacility: false, collectedServiceMinor: EGP(1000), event: 'COMPLETED_PAID', packageRef: 'pkg_ct', at })).toBe(true);
    const hit = pickMxRule(rows, { market: 'EG', service: 'LAB_RADIOLOGY', bookingSource: 'KIOR\u0045X_MARKETPLACE', patientKnownToFacility: false, collectedServiceMinor: EGP(1000), event: 'COMPLETED_PAID', packageRef: 'pkg_ct', at });
    expect(hit?.id).toBe('mcr_pkg');
    const r = calculateMarketplaceCommission(rows, {
      market: 'EG', service: 'LAB_RADIOLOGY', bookingSource: 'KIOR\u0045X_MARKETPLACE',
      patientKnownToFacility: false, collectedServiceMinor: EGP(1000), event: 'COMPLETED_PAID', at, packageRef: 'pkg_ct',
    });
    expect(r.commissionMinor).toBe(EGP(80));
  });

  it('refunds reverse proportionally and full refund clears prior accrual', () => {
    const rows = activeFromDrafts();
    const full = calculateMarketplaceCommission(rows, {
      market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIOR\u0045X_MARKETPLACE',
      patientKnownToFacility: false, collectedServiceMinor: 0, event: 'REFUND_FULL',
      priorAccruedMinor: EGP(90), priorBasisMinor: EGP(600), at,
    });
    expect(full.commissionMinor).toBe(-EGP(90));
    const partial = calculateMarketplaceCommission(rows, {
      market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIOR\u0045X_MARKETPLACE',
      patientKnownToFacility: false, collectedServiceMinor: 0, event: 'REFUND_PARTIAL',
      refundServiceMinor: EGP(300), priorAccruedMinor: EGP(90), priorBasisMinor: EGP(600), at,
    });
    expect(partial.commissionMinor).toBe(-EGP(45));
  });

  it('DRAFT rows never match (caller must pass ACTIVE only — filter is status===ACTIVE)', () => {
    const drafts = activeFromDrafts().map((r) => ({ ...r, status: 'DRAFT' as const }));
    const r = calculateMarketplaceCommission(drafts, {
      market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIOR\u0045X_MARKETPLACE',
      patientKnownToFacility: false, collectedServiceMinor: EGP(600), event: 'COMPLETED_PAID', at,
    });
    expect(r.commissionMinor).toBe(0);
    expect(r.reason).toBe('NO_ACTIVE_RULE');
  });
});
