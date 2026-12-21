/**
 * Control Center security regression matrix (Workstream H / Wave 1).
 *
 * Pins OWASP-style broken-access-control cases against the real permission helpers
 * (internal-roles, route classification, country ABAC, JIT invariants, MFA step-up).
 * Does not mock away canAccessWorkspace / classifyAdminRoute / rolesSatisfyNeed.
 *
 * Synthetic principals only — no PHI, no Gate D / live PSP.
 */
import { describe, expect, it } from '@jest/globals';
import { isFreshStepUp, STEP_UP_ACR } from '../common/auth';
import {
  assertJitSecondPerson,
  assertMarketAllowed,
  assertNotSelfJitGrant,
  allowedMarketsForRoles,
  planJitRoles,
  simulateCommercial,
} from '../ops/control-center-p12';
import { classifyAdminRoute, isAdministrativeSurface } from './admin-route-classification';
import { workspaceForApiRoute, workspaceForOpsPath } from './control-center-workspaces';
import {
  canAccessWorkspace,
  canOpenDashboard,
  hasForbiddenScopeMix,
  LEGACY_BROAD_WORKSPACE_EXCEPTION,
  ownsFlagProduct,
  rolesSatisfyNeed,
  scopedAllows,
} from './internal-roles';
import {
  breakGlassStepUpActivation,
  providerSwitchWouldBypassMfa,
  standingOwnerIsUnrestrictedEmergency,
  standingOwnerLimits,
  trustedMfaAssurance,
} from './privileged-access';
import { privilegedUseOf } from './break-glass';

/** Matrix row: OWASP-ish id → denial predicate that must stay true. */
type Case = { id: string; owasp: string; title: string; deny: () => boolean };

const LEGACY_OFF = { CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'false' } as const;
const LEGACY_ON = { CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'true' } as const;

const MATRIX: readonly Case[] = [
  // ── A01 Broken Access Control: vertical privilege escalation ──
  {
    id: 'CC-SEC-V1',
    owasp: 'A01:2021-Broken Access Control (vertical)',
    title: 'Department ops cannot satisfy Global super_admin needs',
    deny: () =>
      rolesSatisfyNeed(['ops_admin'], ['super_admin'], 'global') === false &&
      rolesSatisfyNeed(['support'], ['super_admin'], 'global') === false &&
      rolesSatisfyNeed(['finance'], ['platform_owner'], 'global') === false,
  },
  {
    id: 'CC-SEC-V2',
    owasp: 'A01:2021-Broken Access Control (vertical)',
    title: 'Product supers cannot stand in for super_admin on Global workspace',
    deny: () =>
      rolesSatisfyNeed(['marketplace_super_admin'], ['super_admin'], 'global') === false &&
      rolesSatisfyNeed(['business_super_admin'], ['super_admin'], 'global') === false &&
      rolesSatisfyNeed(['marketplace_super_admin'], ['super_admin'], undefined) === false,
  },
  {
    id: 'CC-SEC-V3',
    owasp: 'A01:2021-Broken Access Control (vertical)',
    title: 'Support cannot open finance or HR dashboards / Global governance routes',
    deny: () =>
      canOpenDashboard(['support'], 'finance', 'marketplace') === false &&
      canOpenDashboard(['support'], 'hr', 'marketplace') === false &&
      canAccessWorkspace(['support'], 'global', LEGACY_OFF) === false,
  },

  // ── A01: horizontal / cross-product ──
  {
    id: 'CC-SEC-H1',
    owasp: 'A01:2021-Broken Access Control (horizontal / cross-product)',
    title: 'Marketplace super denied Business workspace and Business API prefixes',
    deny: () =>
      canAccessWorkspace(['marketplace_super_admin'], 'business') === false &&
      workspaceForApiRoute('admin/kiorly-plans') === 'business' &&
      workspaceForApiRoute('admin/providers') === 'business',
  },
  {
    id: 'CC-SEC-H2',
    owasp: 'A01:2021-Broken Access Control (horizontal / cross-product)',
    title: 'Business super denied Marketplace workspace and Marketplace API prefixes',
    deny: () =>
      canAccessWorkspace(['business_super_admin'], 'marketplace') === false &&
      workspaceForApiRoute('admin/bookings') === 'marketplace' &&
      workspaceForApiRoute('admin/growth/campaigns') === 'marketplace',
  },
  {
    id: 'CC-SEC-H3',
    owasp: 'A01:2021-Broken Access Control (horizontal / cross-product)',
    title: 'Mixed Marketplace + Business families refused without break-glass',
    deny: () =>
      hasForbiddenScopeMix(['marketplace_super_admin', 'kiorly_ops']) === true &&
      hasForbiddenScopeMix(['ops_admin', 'business_super_admin']) === true &&
      hasForbiddenScopeMix(['platform_owner', 'kiorly_ops']) === false,
  },
  {
    id: 'CC-SEC-H4',
    owasp: 'A01:2021-Broken Access Control (horizontal / cross-console)',
    title: 'Cross-console flag writes denied (FORBIDDEN_CONSOLE_SCOPE pattern)',
    deny: () =>
      ownsFlagProduct(['marketplace_super_admin'], 'kiorly-clinic') === false &&
      ownsFlagProduct(['business_super_admin'], 'marketplace') === false &&
      ownsFlagProduct(['ops_admin'], 'kiorly-pharmacy') === false,
  },

  // ── A01: cross-country / org / tenant shell ──
  {
    id: 'CC-SEC-C1',
    owasp: 'A01:2021-Broken Access Control (cross-country)',
    title: 'Non-governance seats stay Egypt-only even when deployment lists more markets',
    deny: () => {
      const env = { CONTROL_CENTER_MARKETS: 'EG,SA,AE' };
      const ops = allowedMarketsForRoles(['ops_admin'], env);
      const mx = allowedMarketsForRoles(['marketplace_super_admin'], env);
      return (
        ops.length === 1 &&
        ops[0] === 'EG' &&
        mx[0] === 'EG' &&
        assertMarketAllowed(ops, 'SA').ok === false &&
        assertMarketAllowed(ops, 'AE').ok === false &&
        assertMarketAllowed(allowedMarketsForRoles(['platform_owner'], env), 'SA').ok === true
      );
    },
  },
  {
    id: 'CC-SEC-C2',
    owasp: 'A01:2021-Broken Access Control (cross-country)',
    title: 'Conflicting market headers and out-of-scope country both fail closed',
    deny: () =>
      assertMarketAllowed(['EG'], 'SA').ok === false &&
      assertMarketAllowed(['EG'], 'sa').ok === false &&
      assertMarketAllowed(['EG'], undefined).ok === true,
  },
  {
    id: 'CC-SEC-T1',
    owasp: 'A01:2021-Broken Access Control (cross-tenant / org shell)',
    title: 'Scoped Business roles cannot use Marketplace allow-list routes or open other-brand dashboards',
    deny: () =>
      scopedAllows(['kiorly_support'], 'GET admin/bookings') === false &&
      scopedAllows(['kiorly_support'], 'GET admin/growth/campaigns') === false &&
      canOpenDashboard(['kiorly_support'], 'support', 'marketplace') === false &&
      canOpenDashboard(['kiorly_support'], 'support', 'kiorly') === true,
  },

  // ── A01: unknown route classification fail-closed ──
  {
    id: 'CC-SEC-F1',
    owasp: 'A01:2021-Broken Access Control (fail-closed classification)',
    title: 'Unclassified admin / identity surfaces return null (guard → FORBIDDEN_WORKSPACE)',
    deny: () =>
      classifyAdminRoute('admin/totally-unknown-surface-xyz') === null &&
      classifyAdminRoute('admin/secret-new-module') === null &&
      classifyAdminRoute('identity/undocumented-steward-tool') === null &&
      isAdministrativeSurface('admin/totally-unknown-surface-xyz') === true,
  },
  {
    id: 'CC-SEC-F2',
    owasp: 'A01:2021-Broken Access Control (fail-closed classification)',
    title: 'Patient/public prefixes never silently inherit admin workspace class',
    deny: () =>
      classifyAdminRoute('patient/records')?.class === 'PUBLIC' &&
      classifyAdminRoute('identity/me')?.class === 'PUBLIC' &&
      classifyAdminRoute('search')?.class === 'PUBLIC' &&
      isAdministrativeSurface('patient/records') === false,
  },

  // ── A01: unauthorized search / exports ──
  {
    id: 'CC-SEC-S1',
    owasp: 'A01:2021-Broken Access Control (unauthorized search)',
    title: 'Control Center search is Global — product supers and legacy-off ops cannot enter',
    deny: () => {
      const apiWs = workspaceForApiRoute('admin/internal/control-center');
      const opsWs = workspaceForOpsPath('/control-center/search');
      return (
        apiWs === 'global' &&
        opsWs === 'global' &&
        canAccessWorkspace(['marketplace_super_admin'], 'global') === false &&
        canAccessWorkspace(['business_super_admin'], 'global') === false &&
        canAccessWorkspace(['ops_admin'], 'global', LEGACY_OFF) === false &&
        canAccessWorkspace(['support'], 'global', LEGACY_OFF) === false
      );
    },
  },
  {
    id: 'CC-SEC-S2',
    owasp: 'A01:2021-Broken Access Control (unauthorized export)',
    title: 'Finance/export-adjacent Global paths stay out of product-super and out-of-market seats',
    deny: () => {
      const commissions = workspaceForOpsPath('/commissions');
      const finance = workspaceForApiRoute('admin/finance');
      const marketDeny = assertMarketAllowed(allowedMarketsForRoles(['ops_admin']), 'AE').ok === false;
      const sim = simulateCommercial({ currentMrrMinor: 100, proposedMrrMinor: 200 });
      return (
        commissions === 'global' &&
        finance === 'global' &&
        canAccessWorkspace(['marketplace_super_admin'], 'global') === false &&
        marketDeny &&
        sim.mode === 'SIMULATED' &&
        sim.notes.some((n) => /SIMULATED only/i.test(n)) &&
        sim.notes.some((n) => /Gate D remains separate/i.test(n))
      );
    },
  },

  // ── A01: JIT self-grant / self-approval ──
  {
    id: 'CC-SEC-J1',
    owasp: 'A01:2021-Broken Access Control (JIT self-grant)',
    title: 'JIT self-grant denied (SELF_JIT); elevating another sub is allowed by the helper',
    deny: () =>
      assertNotSelfJitGrant('owner_1', 'owner_1').ok === false &&
      (assertNotSelfJitGrant('owner_1', 'owner_1') as { code: string }).code === 'SELF_JIT' &&
      assertNotSelfJitGrant('owner_1', 'agent_2').ok === true,
  },
  {
    id: 'CC-SEC-J2',
    owasp: 'A01:2021-Broken Access Control (JIT self-approval)',
    title: 'JIT maker-checker: grantee and requester cannot approve',
    deny: () => {
      const asGrantee = assertJitSecondPerson('agent_1', 'owner_1', 'agent_1');
      const asMaker = assertJitSecondPerson('owner_1', 'owner_1', 'agent_1');
      const asOther = assertJitSecondPerson('owner_2', 'owner_1', 'agent_1');
      return (
        asGrantee.ok === false &&
        asGrantee.code === 'SELF_APPROVAL' &&
        asMaker.ok === false &&
        asMaker.code === 'SECOND_PERSON_REQUIRED' &&
        asOther.ok === true
      );
    },
  },
  {
    id: 'CC-SEC-J3',
    owasp: 'A01:2021-Broken Access Control (JIT role minting)',
    title: 'JIT cannot mint patient, clinical, platform_owner, or legacy broad roles',
    deny: () =>
      'invalid' in planJitRoles(['patient']) &&
      'invalid' in planJitRoles(['platform_owner']) &&
      'invalid' in planJitRoles(['super_admin']) &&
      'invalid' in planJitRoles(['doctor']) &&
      // R-01×R-09: legacy broad seats must not be recreatable via JIT while NX-CC-LEGACY-BROAD-WORKSPACE exists
      'invalid' in planJitRoles(['ops_admin']) &&
      'invalid' in planJitRoles(['finance']) &&
      'invalid' in planJitRoles(['support']) &&
      'invalid' in planJitRoles(['growth_admin']) &&
      !('invalid' in planJitRoles(['marketplace_super_admin'])) &&
      !('invalid' in planJitRoles(['business_super_admin'])),
  },

  // ── A07 Identification and Authentication Failures: missing MFA ──
  {
    id: 'CC-SEC-M1',
    owasp: 'A07:2021-Identification and Authentication Failures (missing MFA)',
    title: 'Step-up refuses tokens without MFA acr/amr or with stale auth_time',
    deny: () => {
      const now = Date.now();
      const fresh = Math.floor(now / 1000);
      const stale = fresh - 301;
      const noMfa = isFreshStepUp({ acr: undefined, amr: undefined, authTime: fresh }, now) === false;
      const otpOnly = isFreshStepUp({ acr: STEP_UP_ACR, amr: ['otp'], authTime: fresh }, now) === false;
      const staleMfa = isFreshStepUp({ acr: STEP_UP_ACR, amr: ['mfa'], authTime: stale }, now) === false;
      const ok = isFreshStepUp({ acr: STEP_UP_ACR, amr: ['mfa'], authTime: fresh }, now) === true;
      const msEpoch = isFreshStepUp({ acr: STEP_UP_ACR, amr: ['mfa'], authTime: now }, now) === false;
      return noMfa && otpOnly && staleMfa && ok && msEpoch;
    },
  },

  // ── Legacy broad workspace kill switch ──
  {
    id: 'CC-SEC-L1',
    owasp: 'A01:2021-Broken Access Control (legacy broad roles)',
    title: 'NX-CC-LEGACY-BROAD-WORKSPACE off: ops/support/growth cannot enter Business/Global beyond productScope',
    deny: () => {
      expect(LEGACY_BROAD_WORKSPACE_EXCEPTION.id).toBe('NX-CC-LEGACY-BROAD-WORKSPACE');
      return (
        canAccessWorkspace(['ops_admin'], 'business', LEGACY_OFF) === false &&
        canAccessWorkspace(['ops_admin'], 'global', LEGACY_OFF) === false &&
        canAccessWorkspace(['ops_admin'], 'marketplace', LEGACY_OFF) === true &&
        canAccessWorkspace(['support'], 'business', LEGACY_OFF) === false &&
        canAccessWorkspace(['growth_admin'], 'global', LEGACY_OFF) === false &&
        // finance productScope is already global — still allowed on global when kill is on
        canAccessWorkspace(['finance'], 'global', LEGACY_OFF) === true &&
        canAccessWorkspace(['finance'], 'business', LEGACY_OFF) === false &&
        // kill off restores OpsOnly-style breadth for legacy broad seats
        canAccessWorkspace(['ops_admin'], 'business', LEGACY_ON) === true &&
        canAccessWorkspace(['ops_admin'], 'global', LEGACY_ON) === true
      );
    },
  },

  // ── SEC-05: privileged MFA / standing owner / provider switch ──
  {
    id: 'CC-SEC-P1',
    owasp: 'A07:2021-Identification and Authentication Failures (privileged MFA)',
    title: 'SEC-05: standing Platform Owner is never unrestricted emergency; step-up flag default BLOCKED_FOUNDER',
    deny: () => {
      const use = privilegedUseOf({
        tokenRoles: ['platform_owner'],
        jitGrantIds: [],
        method: 'POST',
        routePath: 'admin/internal/staff/:id/offboard',
      });
      const lim = standingOwnerLimits();
      const act = breakGlassStepUpActivation({});
      return (
        standingOwnerIsUnrestrictedEmergency(use) === false &&
        lim.unrestrictedEmergency === false &&
        lim.dailyOpsShortcut === false &&
        act.enabled === false &&
        act.evidence === 'BLOCKED_FOUNDER' &&
        trustedMfaAssurance({ acr: STEP_UP_ACR, amr: ['mfa'], authTime: Math.floor(Date.now() / 1000) }).trusted === true
      );
    },
  },
  {
    id: 'CC-SEC-P2',
    owasp: 'A07:2021-Identification and Authentication Failures (provider switch)',
    title: 'SEC-05: provider switch cannot mint step-up from kiorly:* stamps on a non-privileged issuer',
    deny: () => {
      const now = Math.floor(Date.now() / 1000);
      const staff = 'https://staff.example.test';
      const stamped = {
        iss: 'https://patient.example.test',
        auth_time: now,
        'kiorly:acr': STEP_UP_ACR,
        'kiorly:amr': ['mfa'],
      };
      return providerSwitchWouldBypassMfa(stamped, staff) === false;
    },
  },
];

describe('Control Center security regression matrix (FIXTURE_TESTED)', () => {
  it('registers every Workstream H case id', () => {
    const ids = MATRIX.map((c) => c.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const required of [
      'CC-SEC-V1',
      'CC-SEC-H1',
      'CC-SEC-C1',
      'CC-SEC-F1',
      'CC-SEC-S1',
      'CC-SEC-J1',
      'CC-SEC-J2',
      'CC-SEC-M1',
      'CC-SEC-L1',
      'CC-SEC-P1',
      'CC-SEC-P2',
    ]) {
      expect(ids).toContain(required);
    }
  });

  for (const c of MATRIX) {
    it(`${c.id}: ${c.title}`, () => {
      expect(c.deny()).toBe(true);
    });
  }
});
