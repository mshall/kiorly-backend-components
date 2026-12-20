import {
  ADOPTION_VERTICALS, PRODUCT_ADOPTION_ENABLE_ENV, VERTICAL_MILESTONE_DEFINITIONS,
  buildAdoptionReport, normalizeAdoptionVertical, productAdoptionDenial, productAdoptionEnabled,
  projectProductAdoption, readinessCountsOf, verticalMilestoneCatalogue, verticalMilestonesFor,
  type ProductAdoptionFacts,
} from './control-center-product-adoption';
import { ACTIVE_USAGE_DEFINITION_VERSION } from './active-usage';

const base = (o: Partial<ProductAdoptionFacts> = {}): ProductAdoptionFacts => ({
  orgRef: 'org-1', market: 'EG', vertical: 'CLINIC', name: 'Cairo Clinic', nameAr: 'عيادة القاهرة',
  connectionStatus: null, liveAt: null, registrationId: null, partnerRegistrationActive: null,
  handshakeStatus: null, credentialsStatus: null, readinessSteps: [], readinessCounts: {},
  listingsLive: 0, listingHasFees: false, listingHasNextSlot: false,
  applicationStatus: null, onboardingPct: null, subscriptionReady: null, workspaceProvisioned: null,
  firstMarketplaceBookingAt: null, marketplaceBookingsInWindow: 0,
  firstVerticalBookingAt: null, verticalBookingsInWindow: 0,
  integrationEventsInWindow: 0, firstIntegrationEventAt: null,
  firstStandaloneWorkflowAt: null, standaloneWorkflowsInWindow: 0, standaloneWorkflowKind: null,
  ...o,
});

describe('OPS-02 product adoption analytics (pure)', () => {
  it('is OFF by default and denial names the env key', () => {
    expect(productAdoptionEnabled({})).toBe(false);
    expect(productAdoptionEnabled({ [PRODUCT_ADOPTION_ENABLE_ENV]: 'yes' })).toBe(false);
    for (const v of ['true', '1', 'on', ' TRUE ']) expect(productAdoptionEnabled({ [PRODUCT_ADOPTION_ENABLE_ENV]: v })).toBe(true);
    expect(productAdoptionDenial({})).toEqual(expect.objectContaining({ code: 'FEATURE_DISABLED', key: PRODUCT_ADOPTION_ENABLE_ENV, scope: 'env' }));
    expect(productAdoptionDenial({ [PRODUCT_ADOPTION_ENABLE_ENV]: 'true' })).toBeNull();
  });

  it('documents a distinct milestone catalogue for every healthcare vertical', () => {
    expect(ADOPTION_VERTICALS).toEqual(['CLINIC', 'NURSE', 'PHARMACY', 'LAB', 'RADIOLOGY', 'DENTAL']);
    expect(VERTICAL_MILESTONE_DEFINITIONS.map((d) => d.vertical).sort()).toEqual([...ADOPTION_VERTICALS].sort());
    const firsts = VERTICAL_MILESTONE_DEFINITIONS.map((d) => d.firstSuccessfulWorkflow);
    expect(new Set(firsts).size).toBeGreaterThan(1); // not one generic definition for every vertical
    expect(firsts).toContain('FIRST_STANDALONE_CLINIC_WORKFLOW');
    expect(firsts).toContain('INTEGRATION_GO_LIVE');
    expect(firsts).toContain('FIRST_DENTAL_BOOKING');
    expect(firsts).toContain('FIRST_IMAGING_BOOKING');
    expect(firsts).toContain('FIRST_HOME_VISIT_BOOKING');
    expect(firsts).not.toContain('FIRST_MARKETPLACE_BOOKING'); // connected channel is not the sole Clinic first-workflow
    for (const d of VERTICAL_MILESTONE_DEFINITIONS) {
      expect(d.milestones.length).toBeGreaterThanOrEqual(4);
      expect(d.milestones.every((m) => m.labelEn && m.labelAr && m.ruleEn && m.ruleAr && m.source)).toBe(true);
      expect(d.milestones.some((m) => m.key === d.firstSuccessfulWorkflow)).toBe(true);
    }
    expect(verticalMilestoneCatalogue('PHARMACY')).toHaveLength(1);
    expect(verticalMilestoneCatalogue()).toHaveLength(6);
  });

  it('normalizes nursing aliases without inventing unknown verticals', () => {
    expect(normalizeAdoptionVertical('nursing')).toBe('NURSE');
    expect(normalizeAdoptionVertical('HOME_NURSING')).toBe('NURSE');
    expect(normalizeAdoptionVertical('LAB_NURSE')).toBe('NURSE');
    expect(normalizeAdoptionVertical('clinic')).toBe('CLINIC');
    expect(normalizeAdoptionVertical('casino')).toBeNull();
  });

  it('FINAL-020 Clinic first workflow is standalone (marketplace booking optional, not required)', () => {
    const f = base({
      vertical: 'CLINIC', connectionStatus: 'LIVE', liveAt: '2027-01-01T00:00:00.000Z',
      workspaceProvisioned: true, subscriptionReady: true, listingHasFees: true, listingHasNextSlot: true,
      readinessCounts: { doctors: 2 },
      readinessSteps: [{ key: 'fees', status: 'done' }, { key: 'availability', status: 'done' }],
    });
    const ms = verticalMilestonesFor(f);
    expect(ms.find((m) => m.key === 'PRODUCT_LIVE')?.reached).toBe(true);
    expect(ms.find((m) => m.key === 'WORKFORCE_ACTIVE')?.reached).toBe(true);
    expect(ms.find((m) => m.key === 'FIRST_STANDALONE_CLINIC_WORKFLOW')?.reached).toBe(false);
    expect(ms.find((m) => m.key === 'FIRST_MARKETPLACE_BOOKING')?.applicable).toBe(false);
    expect(ms.some((m) => m.key === 'INTEGRATION_GO_LIVE')).toBe(false);
    const standalone = projectProductAdoption({
      ...f,
      firstStandaloneWorkflowAt: '2027-01-15T00:00:00.000Z',
      standaloneWorkflowsInWindow: 4,
      standaloneWorkflowKind: 'CLINIC_COMPLETED_VISIT',
      standaloneWindowDays: 30,
    }, 30);
    expect(standalone.firstSuccessfulWorkflow).toEqual({
      key: 'FIRST_STANDALONE_CLINIC_WORKFLOW',
      reached: true,
      at: '2027-01-15T00:00:00.000Z',
    });
    expect(standalone.featureUtilization).toEqual({
      kind: 'STANDALONE_WORKFLOWS', inWindow: 4, windowDays: 30,
      definitionVersion: ACTIVE_USAGE_DEFINITION_VERSION, basis: 'COMPLETION',
    });
    expect(standalone.activeUsage).toEqual(expect.objectContaining({
      version: ACTIVE_USAGE_DEFINITION_VERSION, vertical: 'CLINIC', completionEvent: 'CLINICAL_ENCOUNTER_COMPLETED',
      count: 4, active: true, exclusion: null,
    }));
    expect(standalone.standaloneAdoption.inWindow).toBe(4);
    expect(standalone.standaloneAdoption.reached).toBe(true);
    expect(standalone.activationComplete).toBe(true);
    expect(standalone.privacy).toBe('OPERATIONAL_METADATA_ONLY');
    // Marketplace booking alone must not be the only path — still optional channel evidence.
    const marketplaceOnly = projectProductAdoption({
      ...f,
      firstMarketplaceBookingAt: '2027-02-01T00:00:00.000Z',
      marketplaceBookingsInWindow: 3,
    }, 30);
    expect(marketplaceOnly.firstSuccessfulWorkflow.reached).toBe(false);
    expect(marketplaceOnly.activationComplete).toBe(false);
  });

  it('Pharmacy milestones use handshake go-live, not clinic marketplace booking', () => {
    const f = base({
      vertical: 'PHARMACY', connectionStatus: 'LIVE', liveAt: '2027-03-01T00:00:00.000Z',
      registrationId: 'pr_pharmacy_1', handshakeStatus: 'PASSED', credentialsStatus: 'PASSED',
      readinessCounts: { catalogueItems: 12 }, partnerRegistrationActive: true,
    });
    const ms = verticalMilestonesFor(f);
    expect(ms.map((m) => m.key)).toEqual([
      'CREDENTIALS_REGISTERED', 'HANDSHAKE_PASSED', 'CATALOGUE_SYNCED', 'PRODUCT_LIVE', 'INTEGRATION_GO_LIVE', 'INTEGRATION_UTILIZED',
    ]);
    expect(ms.find((m) => m.key === 'INTEGRATION_GO_LIVE')?.reached).toBe(true);
    expect(ms.find((m) => m.key === 'INTEGRATION_UTILIZED')?.reached).toBe(false);
    expect(ms.some((m) => m.key === 'FIRST_MARKETPLACE_BOOKING')).toBe(false);
    const util = projectProductAdoption({ ...f, integrationEventsInWindow: 2, firstIntegrationEventAt: '2027-03-02T00:00:00.000Z' }, 30);
    expect(util.firstSuccessfulWorkflow.reached).toBe(true);
    expect(util.featureUtilization.kind).toBe('INTEGRATION_EVENTS');
    expect(util.integrationAdoption).toEqual(expect.objectContaining({ registered: true, handshakeStatus: 'PASSED', eventsInWindow: 2 }));
  });

  it('Lab, Dental, Radiology and Nurse each use a distinct first-workflow key', () => {
    expect(verticalMilestonesFor(base({ vertical: 'LAB', connectionStatus: 'LIVE', handshakeStatus: 'PASSED' })).map((m) => m.key)).toContain('INTEGRATION_GO_LIVE');
    expect(verticalMilestonesFor(base({ vertical: 'DENTAL', firstVerticalBookingAt: '2027-01-01T00:00:00.000Z' })).find((m) => m.key === 'FIRST_DENTAL_BOOKING')?.reached).toBe(true);
    expect(verticalMilestonesFor(base({ vertical: 'RADIOLOGY', firstVerticalBookingAt: '2027-01-01T00:00:00.000Z' })).find((m) => m.key === 'FIRST_IMAGING_BOOKING')?.reached).toBe(true);
    expect(verticalMilestonesFor(base({ vertical: 'NURSE', firstVerticalBookingAt: '2027-01-01T00:00:00.000Z' })).find((m) => m.key === 'FIRST_HOME_VISIT_BOOKING')?.reached).toBe(true);
    expect(projectProductAdoption(base({ vertical: 'DENTAL', verticalBookingsInWindow: 4 }), 30).featureUtilization).toEqual({
      kind: 'VERTICAL_BOOKINGS', inWindow: 4, windowDays: 30,
      definitionVersion: null, basis: 'LEGACY_OPERATIONAL_PROXY',
    });
  });

  it('D-65: only completion-kind partner evidence counts as active usage (own vertical, matching window, non-synthetic, not a proxy)', () => {
    const live = base({ vertical: 'CLINIC', connectionStatus: 'LIVE', liveAt: '2027-01-01T00:00:00.000Z' });
    // Legacy booking/event counts stay visible as labelled operational proxies, never as D-65 active usage.
    const proxy = projectProductAdoption({ ...live, marketplaceBookingsInWindow: 7 }, 30);
    expect(proxy.activeUsage.active).toBe(false);
    expect(proxy.activeUsage.count).toBe(0);
    expect(proxy.activeUsage.exclusion).toBe('NOT_COMPLETION_EVENT');
    expect(proxy.featureUtilization.definitionVersion).toBeNull();
    expect(proxy.featureUtilization.basis).toBe('LEGACY_OPERATIONAL_PROXY');
    expect(proxy.featureUtilization.inWindow).toBe(7);

    // The signed partner completion aggregate is canonical only for its own vertical and window.
    const completed = (o: Partial<ProductAdoptionFacts>) => projectProductAdoption({
      ...live,
      firstStandaloneWorkflowAt: '2027-01-15T00:00:00.000Z',
      standaloneWorkflowsInWindow: 4,
      standaloneWorkflowKind: 'CLINIC_COMPLETED_VISIT',
      standaloneWindowDays: 30,
      ...o,
    }, 30);
    expect(completed({}).activeUsage.active).toBe(true);
    // No reported window -> fail closed, never assume the requested one.
    const noWindow = completed({ standaloneWindowDays: null });
    expect(noWindow.activeUsage).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: 'WINDOW_UNPROVEN' }));
    expect(noWindow.featureUtilization).toEqual(expect.objectContaining({ kind: 'STANDALONE_WORKFLOWS', inWindow: 0, basis: 'COMPLETION', definitionVersion: ACTIVE_USAGE_DEFINITION_VERSION }));
    // 90-day partner count must not be shown as the 30-day canonical count.
    const mismatched = completed({ standaloneWindowDays: 90, standaloneWorkflowsInWindow: 12 });
    expect(mismatched.activeUsage).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: 'WINDOW_MISMATCH' }));
    expect(mismatched.featureUtilization.inWindow).toBe(0);
    // Another vertical's completion kind is not active usage for this vertical.
    const wrongKind = completed({ standaloneWorkflowKind: 'DENTAL_VISIT_COMPLETED' });
    expect(wrongKind.activeUsage.exclusion).toBe('NOT_COMPLETION_EVENT');
    expect(wrongKind.featureUtilization.inWindow).toBe(0);
    // Synthetic organisations never count active usage.
    const synthetic = completed({ syntheticOrg: true });
    expect(synthetic.activeUsage).toEqual(expect.objectContaining({ count: 0, active: false, exclusion: 'SYNTHETIC_ORG' }));
    expect(synthetic.featureUtilization.inWindow).toBe(0);
    // A 90-day projection accepts the same partner aggregate as canonical when evaluated for 90 days.
    const at90 = projectProductAdoption({
      ...live, firstStandaloneWorkflowAt: '2027-01-15T00:00:00.000Z', standaloneWorkflowsInWindow: 12,
      standaloneWorkflowKind: 'CLINIC_COMPLETED_VISIT', standaloneWindowDays: 90,
    }, 90);
    expect(at90.activeUsage).toEqual(expect.objectContaining({ count: 12, active: true, windowDays: 90, exclusion: null }));
    expect(at90.featureUtilization.inWindow).toBe(12);
  });

  it('readiness counts parse numbers only; report aggregates by vertical without PHI', () => {
    expect(readinessCountsOf({ counts: { doctors: 3.2, invitesPending: 1, catalogueItems: 9, junk: 'x' } })).toEqual(
      expect.objectContaining({ doctors: 3, invitesPending: 1, catalogueItems: 9 }),
    );
    const rows = [
      projectProductAdoption(base({ vertical: 'CLINIC', connectionStatus: 'LIVE', firstStandaloneWorkflowAt: '2027-01-01T00:00:00.000Z', standaloneWorkflowsInWindow: 1, standaloneWorkflowKind: 'CLINIC_COMPLETED_VISIT', standaloneWindowDays: 30, readinessCounts: { doctors: 1 }, listingHasFees: true, listingHasNextSlot: true, workspaceProvisioned: true, subscriptionReady: true, readinessSteps: [{ key: 'fees', status: 'done' }, { key: 'availability', status: 'done' }] }), 30),
      projectProductAdoption(base({ orgRef: 'org-2', vertical: 'PHARMACY', connectionStatus: 'IN_REVIEW' }), 30),
    ];
    const report = buildAdoptionReport(rows);
    expect(report.kind).toBe('adoption');
    expect(report.summary.byVertical.CLINIC.activeOrgs).toBe(1);
    expect(report.summary.byVertical.CLINIC.activeUsageOrgs).toBe(1);
    expect(report.summary.activeUsageOrgs).toBe(1);
    expect(report.summary.activeUsageDefinitionVersion).toBe(ACTIVE_USAGE_DEFINITION_VERSION);
    expect(report.summary.byVertical.PHARMACY.orgs).toBe(1);
    expect(report.rows[0]).toEqual(expect.objectContaining({ orgRef: 'org-1', vertical: 'CLINIC' }));
    expect(JSON.stringify(report)).not.toMatch(/diagnosis|patient|MRN|prescription/i);
  });
});
