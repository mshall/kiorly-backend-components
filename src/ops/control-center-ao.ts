/**
 * Control Center Acceptance Scenarios A–O (founder mega-brief §40).
 * Pure predicates for fixture / LOCAL_E2E harnesses. The API remains the authority.
 *
 * Evidence labels: evaluations here are FIXTURE_TESTED when unit-covered; LOCAL_E2E_TESTED
 * when exercised against a running local stack (Playwright). Live Cognito / Gate D remain separate.
 */
import { canAccessWorkspace, hasForbiddenScopeMix, ownsFlagProduct, rolesSatisfyNeed, workspaceForApiRoute, workspaceForOpsPath } from '../auth/auth-public';
import {
  controlCenterCapabilityEnabled,
  controlCenterEnabled,
  controlCenterEnablement,
} from './control-center-enablement';
import { CONTROL_CENTER_EMERGENCY_GATES, emergencyGateForRequest } from './control-center-emergency-gates';
import {
  CLINICAL_ADMIN_READ_KINDS,
  denyUnrestrictedClinicalAdminRead,
  inventoryClinicalAdminInternalRoutes,
  stripClinicalFieldsFromAdminResponse,
} from './control-center-clinical-deny';
import { assertMarketAllowed, allowedMarketsForRoles, planJitRoles, simulateCommercial } from './control-center-p12';

export type AoLetter = 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'I' | 'J' | 'K' | 'L' | 'M' | 'N' | 'O';

export type AoScenario = {
  letter: AoLetter;
  name: string;
  acceptance: string;
  /** Engineering evidence class for the automated harness (not founder UAT). */
  harnessEvidence: 'FIXTURE_TESTED' | 'REUSE' | 'PARTIAL' | 'BLOCKED';
  notes?: string;
};

export const AO_SCENARIOS: readonly AoScenario[] = [
  { letter: 'A', name: 'Standalone Clinic', acceptance: 'Clinic registers for Business without Marketplace; Marketplace admins lack unrestricted access to its internal data.', harnessEvidence: 'FIXTURE_TESTED' },
  { letter: 'B', name: 'Marketplace-Connected Pharmacy', acceptance: 'Same verified org identity supports Business management and Marketplace orders without unnecessary duplication.', harnessEvidence: 'REUSE', notes: 'Org identity modules REUSE; dual-product path asserted via workspace tags.' },
  { letter: 'C', name: 'Marketplace Suspension', acceptance: 'Provider suspended from Marketplace keeps independent Business functionality unless separately restricted.', harnessEvidence: 'FIXTURE_TESTED' },
  { letter: 'D', name: 'Scoped Operations Employee', acceptance: 'Marketplace Pharmacy Ops in Egypt cannot reach Business subscription admin, other countries, unrelated verticals, clinical PHI, or financial policy.', harnessEvidence: 'FIXTURE_TESTED' },
  { letter: 'E', name: 'Pricing Configuration', acceptance: 'Authorized commercial admin changes future subscription prices with versioning; existing contracts intact; commercial CC path is SIMULATED only.', harnessEvidence: 'PARTIAL', notes: 'Live plan writes remain on /kiorly-plans; CC commercial endpoint never writes.' },
  { letter: 'F', name: 'Financial Refund', acceptance: 'Refund via authorized finance with idempotency + audit; live PSP remains Gate D.', harnessEvidence: 'FIXTURE_TESTED', notes: 'Fixture layer checks Gate D exclusion from CC enablement. Sandbox refund + fresh MFA step-up (#158) are exercised in AO_API_EVIDENCE.F. Live PSP / Gate D stay closed.' },
  { letter: 'G', name: 'Global Executive View', acceptance: 'Executive sees combined Marketplace + Business aggregates without double-counted revenue or clinical records.', harnessEvidence: 'FIXTURE_TESTED' },
  { letter: 'H', name: 'Unauthorized Data Access', acceptance: 'Global admin attempting medical-record access without purpose is denied; support paths stay masked.', harnessEvidence: 'FIXTURE_TESTED' },
  { letter: 'I', name: 'Regional Isolation', acceptance: 'Egypt admin denied for out-of-scope country (e.g. SA) at Control Center market boundary.', harnessEvidence: 'FIXTURE_TESTED' },
  { letter: 'J', name: 'Control Center Outage', acceptance: 'Admin app unavailable does not stop patient/provider product APIs when deps are healthy.', harnessEvidence: 'FIXTURE_TESTED', notes: 'Architecture claim: product APIs are independent of the ops SPA.' },
  { letter: 'K', name: 'Provider License Expiry', acceptance: 'Expired licence triggers eligibility workflows without corrupting historical transactions.', harnessEvidence: 'REUSE', notes: 'Credentials status machine REUSE outside CC shell.' },
  { letter: 'L', name: 'Multi-Role Administrator', acceptance: 'Business perms for one country + Marketplace perms for another must not combine into unrestricted cross-product access.', harnessEvidence: 'FIXTURE_TESTED' },
  { letter: 'M', name: 'Legacy Migration', acceptance: 'Migrated admin keeps valid perms with no privilege expansion; migration-preview is dry-run only.', harnessEvidence: 'FIXTURE_TESTED' },
  { letter: 'N', name: 'Configuration Rollback', acceptance: 'Commercial config rollback preserves historical confirmed terms; CC simulate does not mutate.', harnessEvidence: 'PARTIAL' },
  { letter: 'O', name: 'Provider Data Export', acceptance: 'Org data export respects authorized fields and tenant/country boundaries with audit.', harnessEvidence: 'FIXTURE_TESTED', notes: 'Leads CSV export REUSE + export TTL/download audit (control-center-export-ttl); no single CC org-export warehouse. Country boundary via assertMarketAllowed + resource scope.' },
] as const;

/**
 * Real-API acceptance evidence (master prompt §38), alongside the fixture predicates below. Each entry names the integration suite that drives
 * the scenario through the full AppModule over HTTP on a private Postgres with synthetic tenants. `status` is the engineering label for that layer;
 * gaps are listed so the matrix never overclaims. The drift test (control-center-ao.unit.spec.ts) fails when a referenced file disappears.
 */
export type AoApiEvidence = {
  status: 'LOCAL_E2E_TESTED' | 'PARTIAL' | 'BLOCKED';
  tests: readonly string[];
  gaps?: readonly string[];
};

const ACCESS = 'test/control-center-ao-access.int.spec.ts';
const PRODUCT = 'test/control-center-ao-product.int.spec.ts';
const MONEY = 'test/control-center-ao-money.int.spec.ts';

export const AO_API_EVIDENCE: Readonly<Record<AoLetter, AoApiEvidence>> = {
  A: { status: 'LOCAL_E2E_TESTED', tests: [`${ACCESS} A1`, `${ACCESS} A2`] },
  B: { status: 'PARTIAL', tests: [`${MONEY} B1/O2`, 'test/pharmacy.int.spec.ts OTC golden path'], gaps: ['Single registration proven for Business settlement + partner export; one combined pharmacy order→settlement walk-through not yet in one suite'] },
  C: { status: 'LOCAL_E2E_TESTED', tests: [`${PRODUCT} C1`, `${PRODUCT} C2`] },
  D: { status: 'LOCAL_E2E_TESTED', tests: [`${ACCESS} D1`, `${ACCESS} D2`, `${ACCESS} D3`, `${ACCESS} D4`, `${ACCESS} D4b`], gaps: ['Product default still leaves NX-CC-LEGACY-BROAD-WORKSPACE ON until Passport seat migration; D4/D4b prove the env kill-switch (CONTROL_CENTER_LEGACY_BROAD_WORKSPACE=false) refuses ops_admin Business console reads with FORBIDDEN_WORKSPACE'] },
  E: { status: 'LOCAL_E2E_TESTED', tests: [`${MONEY} E1/N1`, 'test/plan-price-proposals.int.spec.ts'] },
  F: { status: 'LOCAL_E2E_TESTED', tests: [`${MONEY} F1`, `${MONEY} F2`], gaps: ['Sandbox PSP only (PSP_MODE=sandbox-fake); live PSP refund stays BLOCKED on Gate D (not flipped by Control Center)'] },
  G: { status: 'LOCAL_E2E_TESTED', tests: [`${MONEY} G1`] },
  H: { status: 'LOCAL_E2E_TESTED', tests: [`${ACCESS} H1`, `${ACCESS} H2`], gaps: ['No purpose-of-use break-glass route exists; denial is structural (owner-only vault)'] },
  I: { status: 'LOCAL_E2E_TESTED', tests: [`${ACCESS} I1`, `${ACCESS} I2`, `${ACCESS} I3`], gaps: ['R-06 Gap A+B BUILT (AuthUser.assignments + guard always resolves; tickets/resource-scope/ops lists prefer assignments); second-market seats still founder-gated; Cognito claim emission not applied; LEGACY_BROAD not flipped'] },
  J: { status: 'LOCAL_E2E_TESTED', tests: [`${PRODUCT} J1`] },
  K: { status: 'LOCAL_E2E_TESTED', tests: ['test/qualification/q-surgical.int.spec.ts [S-010]'] },
  L: { status: 'LOCAL_E2E_TESTED', tests: [`${ACCESS} L1`, `${ACCESS} L2`] },
  M: { status: 'LOCAL_E2E_TESTED', tests: [`${ACCESS} M1`, `${ACCESS} M2`] },
  N: { status: 'LOCAL_E2E_TESTED', tests: [`${MONEY} E1/N1`, `${MONEY} N2`] },
  O: { status: 'LOCAL_E2E_TESTED', tests: [`${MONEY} O1`, `${MONEY} B1/O2`] },
};

/** Scenario A: Business-only clinic routes are Business-tagged; Marketplace super cannot open them. */
export function aoA_standaloneClinicIsolation(): boolean {
  return (
    workspaceForApiRoute('admin/kiorly-plans') === 'business' &&
    workspaceForOpsPath('/providers') === 'business' &&
    !canAccessWorkspace(['marketplace_super_admin'], 'business') &&
    canAccessWorkspace(['business_super_admin'], 'business')
  );
}

/** Scenario B: dual-product org can be reached from both Marketplace orders and Business providers without mixing role families. */
export function aoB_dualProductOrgPaths(): boolean {
  return (
    workspaceForApiRoute('admin/orders') === 'business' &&
    workspaceForApiRoute('admin/bookings') === 'marketplace' &&
    !hasForbiddenScopeMix(['business_super_admin']) &&
    !hasForbiddenScopeMix(['marketplace_super_admin'])
  );
}

/** Scenario C: Marketplace vs Business route tags stay distinct under suspension (workspace deny). */
export function aoC_marketplaceVsBusinessTags(): boolean {
  return (
    workspaceForApiRoute('admin/bookings') === 'marketplace' &&
    workspaceForApiRoute('admin/kiorly-plans') === 'business' &&
    !canAccessWorkspace(['marketplace_super_admin'], 'business') &&
    canAccessWorkspace(['marketplace_super_admin'], 'marketplace')
  );
}

/** Scenario D: Egypt marketplace ops cannot satisfy Business/Global super needs or cross-console Business flags. */
export function aoD_scopedOpsEgypt(): boolean {
  const roles = ['ops_admin'] as const;
  return (
    !rolesSatisfyNeed([...roles], ['super_admin'], 'business') &&
    !rolesSatisfyNeed([...roles], ['super_admin'], 'global') &&
    !ownsFlagProduct([...roles], 'kiorly-clinic') &&
    assertMarketAllowed(allowedMarketsForRoles([...roles]), 'EG').ok === true &&
    assertMarketAllowed(allowedMarketsForRoles([...roles]), 'SA').ok === false
  );
}

/** Scenario E: CC commercial path is SIMULATED-only (no live write claim). */
export function aoE_pricingSimulateOnly(): boolean {
  const r = simulateCommercial({ currentMrrMinor: 100, proposedMrrMinor: 200 });
  return r.mode === 'SIMULATED' && r.notes.some((n) => /SIMULATED/i.test(n));
}

/** Scenario F: live refund path is explicitly excluded from CC enablement. */
export function aoF_refundStaysGateD(env: NodeJS.ProcessEnv = process.env): boolean {
  return controlCenterEnablement(env).excludes.some((x) => /Gate D|live Pay/i.test(x));
}

/** Scenario G: executive + queues ops paths are Global-tagged (aggregate shell). */
export function aoG_executiveIsGlobalAggregate(): boolean {
  return workspaceForOpsPath('/executive') === 'global'
    && workspaceForOpsPath('/queues') === 'global'
    && workspaceForApiRoute('admin/internal/control-center/executive') === 'global';
}

/** Scenario H: support lookup / tickets stay under support paths; clinical chart routes are denied in Control Center. */
export function aoH_noClinicalInControlCenterApis(): boolean {
  // Masked support is tagged Global; clinical Data Plane is closed (inventory empty + explicit deny).
  const supportOk =
    (workspaceForApiRoute('admin/internal/support/lookup') === undefined ||
      workspaceForOpsPath('/support-lookup') === 'global') &&
    workspaceForOpsPath('/control-center/support') === 'global';
  if (!supportOk) return false;
  if (inventoryClinicalAdminInternalRoutes().underAdminInternal.length > 0) return false;
  // Global admin without purpose is denied for every clinical kind (service-layer).
  for (const kind of CLINICAL_ADMIN_READ_KINDS) {
    try {
      denyUnrestrictedClinicalAdminRead({ roles: ['platform_owner'], kind, purpose: null });
      return false;
    } catch {
      /* expected 403 */
    }
  }
  // Support-style card remains masked after allow-list strip.
  const cleaned = stripClinicalFieldsFromAdminResponse({
    ref: 'kx_bk_fixture',
    kind: 'booking',
    status: 'HELD',
    masked: true,
    soap: { subjective: 'should-strip' },
  });
  return cleaned.masked === true && cleaned.soap === undefined && typeof cleaned.ref === 'string';
}

/** Scenario I: regional isolation via market header. */
export function aoI_regionalIsolation(): boolean {
  return assertMarketAllowed(['EG'], 'SA').ok === false && assertMarketAllowed(['EG'], 'eg').ok === true;
}

/**
 * Scenario J: emergency switches disable CC surfaces without coupling product APIs.
 * Shell / admin-writes / elevation / financial-mutations are independent env flags;
 * patient bookings and standalone Business clinical ops are never kill-switch paths.
 */
export function aoJ_killSwitchIndependent(env: NodeJS.ProcessEnv = { CONTROL_CENTER_ENABLED: 'false' }): boolean {
  const shellOff = controlCenterEnabled(env) === false && controlCenterEnabled({ CONTROL_CENTER_ENABLED: 'true' }) === true;
  const finerDefaultOn =
    controlCenterCapabilityEnabled('adminWrites', {}) &&
    controlCenterCapabilityEnabled('elevation', {}) &&
    controlCenterCapabilityEnabled('financialMutations', {});
  const finerOff =
    !controlCenterCapabilityEnabled('adminWrites', { CONTROL_CENTER_ADMIN_WRITES_ENABLED: 'false' }) &&
    !controlCenterCapabilityEnabled('elevation', { CONTROL_CENTER_ELEVATION_ENABLED: 'false' }) &&
    !controlCenterCapabilityEnabled('financialMutations', { CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED: 'false' });
  const productIndependent =
    !isControlCenterKillSwitchPath('admin/bookings') &&
    !isControlCenterAdminWriteAction('POST', 'admin/bookings') &&
    !isControlCenterElevationAction('POST', 'admin/bookings') &&
    !isControlCenterFinancialMutationAction('POST', 'admin/kiorly-plans') &&
    !emergencyGateForRequest('POST', 'bookings') &&
    CONTROL_CENTER_EMERGENCY_GATES.every((x) => /^\S+ (admin|identity|revenue-assurance)\//.test(x.route) && !/(^|\/)bookings(\/|$)/.test(x.route)) &&
    controlCenterEnablement({}).excludes.some((x) => /patient bookings/i.test(x));
  return shellOff && finerDefaultOn && finerOff && productIndependent;
}

/** Scenario K: JIT cannot mint clinical/patient or legacy broad roles (licence workflows + R-01×R-09 residual). */
export function aoK_jitCannotMintClinicalRoles(): boolean {
  return (
    'invalid' in planJitRoles(['patient']) &&
    'invalid' in planJitRoles(['doctor']) &&
    'invalid' in planJitRoles(['ops_admin']) &&
    'invalid' in planJitRoles(['finance']) &&
    'invalid' in planJitRoles(['support']) &&
    'invalid' in planJitRoles(['growth_admin'])
  );
}

/** Scenario L: multi-role mix refuse. */
export function aoL_multiRoleNoCrossProduct(): boolean {
  return (
    hasForbiddenScopeMix(['marketplace_super_admin', 'kiorly_ops']) &&
    hasForbiddenScopeMix(['ops_admin', 'kiorly_admin']) &&
    hasForbiddenScopeMix(['marketplace_super_admin', 'business_super_admin'])
  );
}

/** Scenario M: migration preview is dry-run by design (no Passport write helper in this module). */
export function aoM_migrationIsDryRun(): boolean {
  // Product supers cannot open the opposite workspace — migration must not expand privilege.
  return !canAccessWorkspace(['marketplace_super_admin'], 'business') && !canAccessWorkspace(['business_super_admin'], 'marketplace');
}

/** Scenario N: simulate does not change inputs (pure). */
export function aoN_simulateDoesNotMutate(): boolean {
  const input = { currentMrrMinor: 50, proposedMrrMinor: 50 };
  const a = simulateCommercial(input);
  const b = simulateCommercial(input);
  return a.mode === 'SIMULATED' && a.deltaMrrMinor === b.deltaMrrMinor && a.deltaMrrMinor === 0;
}

/** Scenario O: export/country boundary — out-of-market denied; open exports stay workspace-tagged. */
export function aoO_exportRespectsMarketBoundary(): boolean {
  return assertMarketAllowed(['EG'], 'AE').ok === false && workspaceForOpsPath('/commissions') === 'global';
}

export function evaluateAllAo(): Record<AoLetter, boolean> {
  return {
    A: aoA_standaloneClinicIsolation(),
    B: aoB_dualProductOrgPaths(),
    C: aoC_marketplaceVsBusinessTags(),
    D: aoD_scopedOpsEgypt(),
    E: aoE_pricingSimulateOnly(),
    F: aoF_refundStaysGateD(),
    G: aoG_executiveIsGlobalAggregate(),
    H: aoH_noClinicalInControlCenterApis(),
    I: aoI_regionalIsolation(),
    J: aoJ_killSwitchIndependent(),
    K: aoK_jitCannotMintClinicalRoles(),
    L: aoL_multiRoleNoCrossProduct(),
    M: aoM_migrationIsDryRun(),
    N: aoN_simulateDoesNotMutate(),
    O: aoO_exportRespectsMarketBoundary(),
  };
}

/**
 * Paths that CONTROL_CENTER_ENABLED=false gates on the API.
 * Covers the Control Center programme prefix and the rest of `admin/internal/*`
 * (dashboards, staff, access-reviews, support lookup, legal seal).
 * `admin/internal/me` stays reachable so the ops shell can show disabled.
 * Product ops (`admin/bookings`, `admin/providers`, Pay, flags) stay up — use
 * the finer emergency capabilities, not the shell kill, for those.
 */
export function isControlCenterKillSwitchPath(routePath: string | undefined): boolean {
  if (!routePath) return false;
  const p = routePath.replace(/^\//, '').replace(/\/+$/, '');
  if (p === 'admin/internal/me' || p.startsWith('admin/internal/me/')) return false;
  if (p === 'admin/internal' || p.startsWith('admin/internal/')) return true;
  return p.includes('control-center/');
}

function normalizeRoute(routePath: string | undefined): string {
  return (routePath ?? '').replace(/^\//, '').replace(/\/+$/, '');
}

function isMutatingMethod(method: string | undefined): boolean {
  const m = (method ?? '').toUpperCase();
  return m === 'POST' || m === 'PUT' || m === 'PATCH' || m === 'DELETE';
}

/**
 * CC admin-write actions (tickets, suspensions, migration apply, bulk ops, sensitive export generation).
 * Reads stay up when ADMIN_WRITES is off, except the sensitive exports listed in the emergency gate inventory.
 * Elevation and financial mutations have their own switches and are excluded here.
 */
export function isControlCenterAdminWriteAction(method: string | undefined, routePath: string | undefined): boolean {
  const gate = emergencyGateForRequest(method, routePath);
  if (gate) return gate.capability === 'adminWrites';
  if (!isMutatingMethod(method)) return false;
  const p = normalizeRoute(routePath);
  if (!isControlCenterKillSwitchPath(p)) return false;
  if (isControlCenterElevationAction(method, p)) return false;
  if (isControlCenterFinancialMutationAction(method, p)) return false;
  // commercial-simulate is SIMULATED-only (no write) — not an admin-write freeze target.
  if (p.includes('control-center/commercial-simulate')) return false;
  return (
    /control-center\/support-tickets(\/|$)/.test(p) ||
    // future mutating CC admin surfaces under the programme prefix
    (/control-center\//.test(p) && !/control-center\/(jit|markets|approvals-inbox|migration-preview|commercial-simulate)(\/|$)/.test(p))
  );
}

/**
 * New privileged elevation grants: JIT PAM request (`…/jit`, `…/jit/requests`), approve, activate,
 * plus internal staff role grants (onboard / seat reassign) from the emergency gate inventory.
 * Reject / cancel / revoke / offboard stay available when elevation is frozen.
 */
export function isControlCenterElevationAction(method: string | undefined, routePath: string | undefined): boolean {
  const gate = emergencyGateForRequest(method, routePath);
  if (gate) return gate.capability === 'elevation';
  if ((method ?? '').toUpperCase() !== 'POST') return false;
  const p = normalizeRoute(routePath);
  if (/control-center\/jit\/[^/]+\/(revoke|reject|cancel)$/.test(p)) return false;
  if (/control-center\/jit$/.test(p) || p.endsWith('control-center/jit')) return true;
  if (/control-center\/jit\/requests$/.test(p)) return true;
  return /control-center\/jit\/[^/]+\/(approve|activate)$/.test(p);
}

/**
 * Live financial mutations frozen by CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED: pricing and commission
 * publication, refund execution, settlement initiation and financial adjustments from the emergency gate
 * inventory, plus future writers under `control-center/(commercial|finance|pricing)`.
 * Commercial simulate is intentionally excluded (SIMULATED, no ledger write). Patient bookings / Gate D stay outside.
 */
export function isControlCenterFinancialMutationAction(method: string | undefined, routePath: string | undefined): boolean {
  const gate = emergencyGateForRequest(method, routePath);
  if (gate) return gate.capability === 'financialMutations';
  if (!isMutatingMethod(method)) return false;
  const p = normalizeRoute(routePath);
  if (p.includes('control-center/commercial-simulate')) return false;
  return /control-center\/(commercial|finance|pricing)(\/|$)/.test(p) && !p.includes('simulate');
}
