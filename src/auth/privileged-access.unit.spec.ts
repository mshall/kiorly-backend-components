/**
 * SEC-05 — privileged MFA / JIT / Break Glass scaffolding (FIXTURE_TESTED).
 * Pins real helpers — does not mock the security decisions under test.
 */
import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { JIT_ALLOW_ROLES } from '../common/jit-allow-roles';
import {
  elevatingRolesOf,
  isElevatableRole,
  isStandingBreakGlass,
  privilegedUseOf,
  requiresBreakGlassStepUp,
} from './break-glass';
import {
  BREAK_GLASS_REQUIREMENTS,
  SEC05_BLOCKED_FOUNDER,
  STEP_UP_ACR,
  breakGlassLifecycleStatus,
  breakGlassNotifyOutboxEnforced,
  breakGlassStepUpActivation,
  jitBreakGlassScaffoldingEvidence,
  mfaClaimsForIssuer,
  planPostUseReview,
  privilegedNotifyOutboxEvent,
  privilegedSessionLiveness,
  privilegedSessionPolicy,
  privilegedUseMfaPreference,
  privilegedUseOf as classify,
  providerSwitchWouldBypassMfa,
  requiresPrivilegedSessionCheck,
  standingOwnerIsUnrestrictedEmergency,
  standingOwnerLimits,
  trustedMfaAssurance,
} from './privileged-access';
import {
  JIT_TTL_MAX_MIN,
  approvalDecision,
  grantAppliesTo,
  planJitRequest,
  requestDecision,
} from '../ops/control-center-jit';

const NOW = new Date('2026-12-14T10:00:00Z');
const freshAuth = Math.floor(NOW.getTime() / 1000);

describe('SEC-05 privileged MFA assurance (FIXTURE_TESTED)', () => {
  it('trusted MFA requires MFA acr + amr + fresh auth_time (seconds)', () => {
    expect(trustedMfaAssurance({ acr: undefined, amr: ['mfa'], authTime: freshAuth }, NOW.getTime()).trusted).toBe(false);
    expect(trustedMfaAssurance({ acr: STEP_UP_ACR, amr: ['otp'], authTime: freshAuth }, NOW.getTime()).trusted).toBe(false);
    expect(trustedMfaAssurance({ acr: STEP_UP_ACR, amr: ['mfa'], authTime: freshAuth - 301 }, NOW.getTime()).trusted).toBe(false);
    expect(trustedMfaAssurance({ acr: STEP_UP_ACR, amr: ['mfa'], authTime: freshAuth }, NOW.getTime())).toMatchObject({
      trusted: true,
      fresh: true,
    });
  });

  it('provider switching must not bypass MFA: kiorex:* stamps on a non-privileged issuer stay untrusted', () => {
    const staff = 'https://staff.example.test/pool';
    const patient = 'https://patient.example.test/pool';
    const stamped = {
      iss: patient,
      auth_time: freshAuth,
      'kiorex:acr': STEP_UP_ACR,
      'kiorex:amr': ['mfa'],
    };
    expect(mfaClaimsForIssuer(stamped, { privilegedIssuer: staff, tokenIssuer: patient })).toEqual({
      acr: undefined,
      amr: undefined,
    });
    expect(providerSwitchWouldBypassMfa(stamped, staff, NOW.getTime())).toBe(false);

    const fromStaff = {
      iss: staff,
      auth_time: freshAuth,
      'kiorex:acr': STEP_UP_ACR,
      'kiorex:amr': ['mfa'],
    };
    expect(mfaClaimsForIssuer(fromStaff, { privilegedIssuer: staff, tokenIssuer: staff })).toEqual({
      acr: STEP_UP_ACR,
      amr: ['mfa'],
    });
    expect(providerSwitchWouldBypassMfa(fromStaff, staff, NOW.getTime())).toBe(true);
  });

  it('CONTROL_CENTER_BREAK_GLASS_STEP_UP stays BLOCKED_FOUNDER when unset; synthetic on is FIXTURE_TESTED', () => {
    expect(breakGlassStepUpActivation({})).toMatchObject({ enabled: false, evidence: 'BLOCKED_FOUNDER' });
    expect(breakGlassStepUpActivation({ CONTROL_CENTER_BREAK_GLASS_STEP_UP: 'true' })).toMatchObject({
      enabled: true,
      evidence: 'FIXTURE_TESTED',
    });
    expect(SEC05_BLOCKED_FOUNDER.some((s) => /Cognito/i.test(s))).toBe(true);
  });

  it('privileged-use outbox notify is opt-in (default off keeps SIMULATED / growth outbox-clean)', () => {
    expect(breakGlassNotifyOutboxEnforced({})).toBe(false);
    expect(breakGlassNotifyOutboxEnforced({ CONTROL_CENTER_BREAK_GLASS_NOTIFY_OUTBOX: 'true' })).toBe(true);
    expect(SEC05_BLOCKED_FOUNDER.some((s) => /NOTIFY_OUTBOX/i.test(s))).toBe(true);
  });
});

describe('SEC-05 privileged session idle / max-age (FIXTURE_TESTED)', () => {
  it('policy defaults to unenforced (BLOCKED_FOUNDER live path) with 30m idle / 8h max', () => {
    const p = privilegedSessionPolicy({});
    expect(p.enforced).toBe(false);
    expect(p.idleMs).toBe(30 * 60_000);
    expect(p.maxAgeMs).toBe(8 * 60 * 60_000);
    expect(privilegedSessionPolicy({ CONTROL_CENTER_PRIVILEGED_SESSION_ENFORCE: 'true' }).enforced).toBe(true);
  });

  it('liveness: idle / max_age / revoked decided server-side', () => {
    const policy = { idleMs: 60_000, maxAgeMs: 120_000, enforced: true };
    const createdAt = new Date(NOW.getTime() - 30_000);
    expect(
      privilegedSessionLiveness({
        revokedAt: null,
        lastSeenAt: new Date(NOW.getTime() - 10_000),
        createdAt,
        now: NOW,
        policy,
      }),
    ).toBe('ok');
    expect(
      privilegedSessionLiveness({
        revokedAt: null,
        lastSeenAt: new Date(NOW.getTime() - 61_000),
        createdAt,
        now: NOW,
        policy,
      }),
    ).toBe('idle');
    expect(
      privilegedSessionLiveness({
        revokedAt: null,
        lastSeenAt: NOW,
        createdAt: new Date(NOW.getTime() - 121_000),
        now: NOW,
        policy,
      }),
    ).toBe('max_age');
    expect(
      privilegedSessionLiveness({
        revokedAt: NOW,
        lastSeenAt: NOW,
        createdAt,
        now: NOW,
        policy,
      }),
    ).toBe('revoked');
  });

  it('only standing break-glass or JIT-elevated requests pay the privileged session check', () => {
    expect(requiresPrivilegedSessionCheck({ tokenRoles: ['support'], jitGrantIds: [] })).toBe(false);
    expect(requiresPrivilegedSessionCheck({ tokenRoles: ['platform_owner'], jitGrantIds: [] })).toBe(true);
    expect(requiresPrivilegedSessionCheck({ tokenRoles: ['support'], jitGrantIds: ['g1'] })).toBe(true);
  });
});

describe('SEC-05 standing Platform Owner is not unrestricted emergency (FIXTURE_TESTED)', () => {
  it('limits pin cannotBypass + no daily-ops shortcut + not unrestrictedEmergency', () => {
    const lim = standingOwnerLimits();
    expect(lim.unrestrictedEmergency).toBe(false);
    expect(lim.dailyOpsShortcut).toBe(false);
    expect(lim.exceptionalAccessMaxHours).toBe(8);
    expect(lim.cannotBypass).toEqual(
      expect.arrayContaining(['data_residency', 'tenant_isolation', 'clinical_purpose', 'contractual_boundaries']),
    );
  });

  it('standing owner use is classified break_glass and never flagged unrestricted emergency', () => {
    const use = privilegedUseOf({
      tokenRoles: ['platform_owner'],
      jitGrantIds: [],
      method: 'POST',
      routePath: 'admin/internal/staff/:id/offboard',
    });
    expect(use?.kind).toBe('break_glass');
    expect(standingOwnerIsUnrestrictedEmergency(use)).toBe(false);
    expect(standingOwnerIsUnrestrictedEmergency(null)).toBe(false);
    const pref = privilegedUseMfaPreference(use, {});
    expect(pref).toEqual({ preferred: true, enforced: false });
    expect(privilegedUseMfaPreference(use, { CONTROL_CENTER_BREAK_GLASS_STEP_UP: 'true' }).enforced).toBe(true);
  });
});

describe('SEC-05 Break Glass lifecycle + notifications + post-use review (FIXTURE_TESTED)', () => {
  it('lifecycle checklist is complete only when every requirement is evidenced', () => {
    expect(breakGlassLifecycleStatus({}).complete).toBe(false);
    expect(breakGlassLifecycleStatus({}).missing).toEqual([...BREAK_GLASS_REQUIREMENTS]);
    const full = Object.fromEntries(BREAK_GLASS_REQUIREMENTS.map((r) => [r, true])) as Record<(typeof BREAK_GLASS_REQUIREMENTS)[number], true>;
    expect(breakGlassLifecycleStatus(full)).toEqual({
      complete: true,
      missing: [],
      present: [...BREAK_GLASS_REQUIREMENTS],
    });
  });

  it('JIT PAM scaffolding covers every Break Glass requirement on the synthetic path', () => {
    const evidence = jitBreakGlassScaffoldingEvidence({
      hasJustification: true,
      hasExactScope: true,
      freshMfaOnMutatingRoutes: true,
      hasSecondPersonApproval: true,
      hasExpiration: true,
      hasUsageAudit: true,
      hasSecurityNotification: true,
      hasRevocation: true,
      hasPostUseReview: true,
    });
    expect(breakGlassLifecycleStatus(evidence).complete).toBe(true);
  });

  it('security notification outbox is record-only (mock delivery, refs only)', () => {
    const evt = privilegedNotifyOutboxEvent({
      kind: 'USED',
      useKind: 'break_glass',
      actorSub: 'owner_1',
      routeKey: 'POST admin/internal/staff/:id/offboard',
      method: 'POST',
      mutating: true,
      stepUpFresh: true,
      legacyAlias: false,
    }, NOW);
    expect(evt.type).toBe('ControlCenterBreakGlassUsed');
    expect(evt.payload.delivery).toBe('mock');
    expect(evt.target).toBe('INTERNAL');
    expect(evt.payload.actorSub).toBe('owner_1');
    expect(Object.keys(evt.payload).sort()).toEqual([
      'actorSub', 'delivery', 'grantId', 'jitGrantIds', 'kind', 'legacyAlias', 'method', 'mutating',
      'notifiedAt', 'reason', 'routeKey', 'scope', 'stepUpFresh', 'useKind',
    ].sort());
  });

  it('post-use review is PENDING_REVIEW with full checklist and 24h due window', () => {
    const review = planPostUseReview({
      useKind: 'jit',
      actorSub: 'agent_2',
      grantId: 'g1',
      usedAt: NOW,
      expiresAt: new Date(NOW.getTime() + 60_000),
      reason: 'Incident INC-42',
      scope: { product: 'marketplace', market: 'EG' },
    });
    expect(review.status).toBe('PENDING_REVIEW');
    expect(review.checklist).toEqual([...BREAK_GLASS_REQUIREMENTS]);
    expect(review.dueBy).toBe(new Date(NOW.getTime() + 24 * 60 * 60_000).toISOString());
    const notify = privilegedNotifyOutboxEvent({
      kind: 'POST_USE_REVIEW',
      useKind: 'jit',
      actorSub: review.actorSub,
      grantId: review.grantId,
      reason: review.reason,
      scope: review.scope,
    }, NOW);
    expect(notify.type).toBe('ControlCenterBreakGlassPostUseReview');
    expect(notify.payload.delivery).toBe('mock');
  });
});

describe('SEC-05 JIT grant→use invariants preserved (FIXTURE_TESTED, real helpers)', () => {
  it('scope survives grant→use; expiry / revoke at use-time; no legacy broad via elevation', () => {
    const reason = 'Synthetic incident needs marketplace elevation';
    const plan = planJitRequest({ roles: ['marketplace_super_admin'], scope: { product: 'marketplace', market: 'EG', orgId: 'org_a' }, reason });
    expect(plan.ok).toBe(true);
    if (!plan.ok) return;

    const g = {
      scopeProduct: plan.plan.scope.product,
      scopeMarket: plan.plan.scope.market,
      scopeVertical: plan.plan.scope.vertical,
      scopeOrgId: plan.plan.scope.orgId,
    };
    expect(grantAppliesTo(g, { market: 'EG', workspace: 'marketplace', orgId: 'org_a' })).toBe(true);
    expect(grantAppliesTo(g, { market: 'EG', workspace: 'marketplace' })).toBe(false);
    expect(grantAppliesTo(g, { market: 'SA', workspace: 'marketplace', orgId: 'org_a' })).toBe(false);

    const row = {
      granteeSub: 'agent_2',
      grantedBy: 'owner_1',
      grantedRoles: ['marketplace_super_admin', 'ops_admin', 'platform_owner'],
      reason,
      expiresAt: new Date(NOW.getTime() + 60_000),
      revokedAt: null,
    };
    expect(elevatingRolesOf(row, NOW)).toEqual({ roles: ['marketplace_super_admin'], rejected: ['INELIGIBLE_ROLE'] });
    expect(elevatingRolesOf({ ...row, expiresAt: new Date(NOW.getTime() - 1) }, NOW).roles).toEqual([]);
    expect(elevatingRolesOf({ ...row, revokedAt: NOW }, NOW).roles).toEqual([]);
    expect(isElevatableRole('ops_admin')).toBe(false);
    expect(isElevatableRole('finance')).toBe(false);
    expect([...JIT_ALLOW_ROLES].sort()).toEqual(['business_super_admin', 'marketplace_super_admin']);
    expect(planJitRequest({ roles: ['ops_admin'], reason }).ok).toBe(false);
    expect(JIT_TTL_MAX_MIN).toBe(480);
  });

  it('maker-checker + standing seat classification stay intact', () => {
    expect(requestDecision({ sub: 'owner_1', roles: ['platform_owner'] }, 'owner_1')).toMatchObject({ ok: false, code: 'SELF_JIT' });
    expect(approvalDecision({ sub: 'owner_1', roles: ['platform_owner'] }, {
      granteeSub: 'agent_2',
      requestedBy: 'owner_1',
      grantedBy: 'owner_1',
      requestedRoles: ['marketplace_super_admin'],
    })).toMatchObject({ ok: false, code: 'SECOND_PERSON_REQUIRED' });
    expect(isStandingBreakGlass(['platform_owner'])).toBe(true);
    expect(classify({ tokenRoles: ['support'], jitGrantIds: ['g1'], method: 'POST', routePath: 'admin/bookings' })?.kind).toBe('jit');
    expect(requiresBreakGlassStepUp(
      privilegedUseOf({ tokenRoles: ['platform_owner'], jitGrantIds: [], method: 'POST', routePath: 'admin/internal/staff/:id/offboard' }),
      { CONTROL_CENTER_BREAK_GLASS_STEP_UP: 'true' },
    )).toBe(true);
  });

  it('obsolete P12 direct grant writers stay removed', () => {
    const src = readFileSync(resolve(__dirname, '../ops/control-center-p12.service.ts'), 'utf8');
    expect(src).toMatch(/Direct-grant JIT writers[\s\S]*removed/);
    expect(src).not.toMatch(/^\s*(async\s+)?grantJit\s*\(/m);
    expect(src).not.toMatch(/^\s*(async\s+)?listJit\s*\(/m);
    expect(src).not.toMatch(/^\s*(async\s+)?revokeJit\s*\(/m);
    expect(src).not.toMatch(/^\s*(async\s+)?activeJitRoles\s*\(/m);
  });
});
