import {
  ELEVATION_REASON_MIN,
  NEVER_ELEVATABLE_ROLES,
  PrivilegedUseLedger,
  breakGlassStepUpEnforced,
  elevatingRolesOf,
  isElevatableRole,
  isLiveGrant,
  isStandingBreakGlass,
  mayCarryElevation,
  privilegedUseOf,
  requiresBreakGlassStepUp,
  usesLegacyBreakGlassAlias,
} from './break-glass';

const NOW = new Date('2026-12-13T10:00:00Z');
const inMinutes = (m: number) => new Date(NOW.getTime() + m * 60_000);
const grant = (over: Partial<Parameters<typeof elevatingRolesOf>[0]> = {}) => ({
  granteeSub: 'staff_1',
  grantedBy: 'owner_1',
  grantedRoles: ['marketplace_super_admin'],
  reason: 'Incident INC-42: provider sync outage',
  expiresAt: inMinutes(30),
  revokedAt: null,
  ...over,
});

describe('break-glass: standing platform_owner vs emergency elevation', () => {
  it('standing break-glass is the platform_owner seat or its legacy alias only', () => {
    expect(isStandingBreakGlass(['platform_owner'])).toBe(true);
    expect(isStandingBreakGlass(['super_admin'])).toBe(true);
    expect(isStandingBreakGlass(['marketplace_super_admin'])).toBe(false);
    expect(isStandingBreakGlass(['business_super_admin', 'ops_admin'])).toBe(false);
    expect(usesLegacyBreakGlassAlias(['super_admin'])).toBe(true);
    expect(usesLegacyBreakGlassAlias(['platform_owner'])).toBe(false);
  });

  it('only internal principals pay the per-request grant lookup', () => {
    expect(mayCarryElevation([])).toBe(false);
    expect(mayCarryElevation(['patient'])).toBe(false);
    expect(mayCarryElevation(['clinician', 'provider_admin'])).toBe(false);
    expect(mayCarryElevation(['support'])).toBe(true);
    expect(mayCarryElevation(['kiorly_support'])).toBe(true);
  });

  it('role allow-list: elevation only adds product supers (parity with write-time JIT_ALLOW_ROLES); never break-glass, legacy broad, patient or clinical', () => {
    for (const r of NEVER_ELEVATABLE_ROLES) expect(isElevatableRole(r)).toBe(false);
    expect(isElevatableRole('patient')).toBe(false);
    expect(isElevatableRole('clinician')).toBe(false);
    expect(isElevatableRole('arbitrary')).toBe(false);
    expect(isElevatableRole('marketplace_super_admin')).toBe(true);
    expect(isElevatableRole('business_super_admin')).toBe(true);
    // Use-time scrub: legacy broad seats stay off even if a stale grant row lists them (#184 write-time + R-09 use-time).
    expect(isElevatableRole('finance')).toBe(false);
    expect(isElevatableRole('ops_admin')).toBe(false);
    expect(isElevatableRole('support')).toBe(false);
    expect(isElevatableRole('growth_admin')).toBe(false);
  });
});

describe('break-glass: use-time grant policy (elevatingRolesOf)', () => {
  it('expiry and revocation are decided server-side', () => {
    expect(isLiveGrant({ expiresAt: inMinutes(1), revokedAt: null }, NOW)).toBe(true);
    expect(isLiveGrant({ expiresAt: NOW, revokedAt: null }, NOW)).toBe(false);
    expect(isLiveGrant({ expiresAt: inMinutes(-1), revokedAt: null }, NOW)).toBe(false);
    expect(isLiveGrant({ expiresAt: inMinutes(30), revokedAt: inMinutes(-5) }, NOW)).toBe(false);
    expect(elevatingRolesOf(grant({ expiresAt: inMinutes(-1) }), NOW)).toEqual({ roles: [], rejected: ['NOT_LIVE'] });
    expect(elevatingRolesOf(grant({ revokedAt: inMinutes(-1) }), NOW)).toEqual({ roles: [], rejected: ['NOT_LIVE'] });
  });

  it('a live, justified, second-person grant adds only allow-listed product-super roles', () => {
    expect(elevatingRolesOf(grant({ grantedRoles: ['marketplace_super_admin', 'marketplace_super_admin', 'business_super_admin'] }), NOW)).toEqual({
      roles: ['marketplace_super_admin', 'business_super_admin'],
      rejected: [],
    });
  });

  it('self-granted rows never elevate', () => {
    expect(elevatingRolesOf(grant({ grantedBy: 'staff_1', grantedRoles: ['marketplace_super_admin'] }), NOW)).toEqual({ roles: [], rejected: ['SELF_GRANTED'] });
    expect(elevatingRolesOf(grant({ grantedBy: '', grantedRoles: ['marketplace_super_admin'] }), NOW)).toEqual({ roles: [], rejected: ['SELF_GRANTED'] });
  });

  it('justification is required', () => {
    expect(elevatingRolesOf(grant({ reason: '', grantedRoles: ['marketplace_super_admin'] }), NOW)).toEqual({ roles: [], rejected: ['NO_JUSTIFICATION'] });
    expect(elevatingRolesOf(grant({ reason: ' '.repeat(10), grantedRoles: ['marketplace_super_admin'] }), NOW)).toEqual({ roles: [], rejected: ['NO_JUSTIFICATION'] });
    expect(elevatingRolesOf(grant({ reason: 'x'.repeat(ELEVATION_REASON_MIN), grantedRoles: ['marketplace_super_admin'] }), NOW).roles).toEqual(['marketplace_super_admin']);
  });

  it('ineligible roles (break-glass, legacy broad, patient) are dropped; allow-listed supers still apply', () => {
    expect(elevatingRolesOf(grant({ grantedRoles: ['platform_owner', 'marketplace_super_admin', 'finance', 'ops_admin'] }), NOW)).toEqual({
      roles: ['marketplace_super_admin'],
      rejected: ['INELIGIBLE_ROLE'],
    });
    expect(elevatingRolesOf(grant({ grantedRoles: ['super_admin', 'patient', 'support'] }), NOW)).toEqual({ roles: [], rejected: ['INELIGIBLE_ROLE'] });
  });

  it('PAM rows before activation (empty grantedRoles) add nothing', () => {
    expect(elevatingRolesOf(grant({ grantedRoles: [], grantedBy: 'staff_1' }), NOW).roles).toEqual([]);
    expect(elevatingRolesOf(grant({ grantedRoles: [] }), NOW)).toEqual({ roles: [], rejected: [] });
  });
});

describe('break-glass: privileged use audit + optional step-up', () => {
  const admin = 'admin/internal/staff/:id/offboard';

  it('standing break-glass on an administrative surface is a break-glass use', () => {
    expect(privilegedUseOf({ tokenRoles: ['platform_owner'], jitGrantIds: [], method: 'POST', routePath: admin }))
      .toEqual({ kind: 'break_glass', action: 'internal.break_glass_used', mutating: true, legacyAlias: false });
    expect(privilegedUseOf({ tokenRoles: ['super_admin'], jitGrantIds: [], method: 'GET', routePath: 'admin/bookings' }))
      .toEqual({ kind: 'break_glass', action: 'internal.break_glass_used', mutating: false, legacyAlias: true });
  });

  it('JIT-elevated requests on administrative surfaces are a JIT use; standing seat wins when both apply', () => {
    expect(privilegedUseOf({ tokenRoles: ['support'], jitGrantIds: ['g1'], method: 'PATCH', routePath: 'admin/bookings' }))
      .toEqual({ kind: 'jit', action: 'internal.jit_elevation_used', mutating: true, legacyAlias: false });
    expect(privilegedUseOf({ tokenRoles: ['platform_owner'], jitGrantIds: ['g1'], method: 'GET', routePath: 'admin/bookings' })?.kind).toBe('break_glass');
  });

  it('patient / public surfaces and unelevated principals are not privileged uses', () => {
    expect(privilegedUseOf({ tokenRoles: ['platform_owner'], jitGrantIds: [], method: 'POST', routePath: 'patient/appointments' })).toBeNull();
    expect(privilegedUseOf({ tokenRoles: ['platform_owner'], jitGrantIds: [], method: 'GET', routePath: undefined })).toBeNull();
    expect(privilegedUseOf({ tokenRoles: ['marketplace_super_admin'], jitGrantIds: [], method: 'POST', routePath: 'admin/bookings' })).toBeNull();
  });

  it('break-glass step-up beyond @StepUp routes is opt-in and only for mutating break-glass uses', () => {
    const write = privilegedUseOf({ tokenRoles: ['platform_owner'], jitGrantIds: [], method: 'POST', routePath: admin });
    const read = privilegedUseOf({ tokenRoles: ['platform_owner'], jitGrantIds: [], method: 'GET', routePath: admin });
    const jit = privilegedUseOf({ tokenRoles: ['support'], jitGrantIds: ['g1'], method: 'POST', routePath: admin });
    expect(breakGlassStepUpEnforced({})).toBe(false);
    expect(requiresBreakGlassStepUp(write, {})).toBe(false);
    const on = { CONTROL_CENTER_BREAK_GLASS_STEP_UP: 'true' };
    expect(requiresBreakGlassStepUp(write, on)).toBe(true);
    expect(requiresBreakGlassStepUp(read, on)).toBe(false);
    expect(requiresBreakGlassStepUp(jit, on)).toBe(false);
    expect(requiresBreakGlassStepUp(null, on)).toBe(false);
  });

  it('ledger audits every write and one read per session per window', () => {
    const ledger = new PrivilegedUseLedger(60_000, 2);
    const read = { kind: 'break_glass' as const, action: 'internal.break_glass_used' as const, mutating: false, legacyAlias: false };
    const write = { ...read, mutating: true };
    expect(ledger.shouldAudit(read, 'o1', 's1', 0)).toBe(true);
    expect(ledger.shouldAudit(read, 'o1', 's1', 30_000)).toBe(false);
    expect(ledger.shouldAudit(write, 'o1', 's1', 30_000)).toBe(true);
    expect(ledger.shouldAudit(write, 'o1', 's1', 30_001)).toBe(true);
    expect(ledger.shouldAudit(read, 'o1', 's2', 30_000)).toBe(true);
    expect(ledger.shouldAudit(read, 'o1', 's1', 60_000)).toBe(true);
    expect(ledger.shouldAudit(read, 'o2', 's1', 60_000)).toBe(true);
    expect(ledger.shouldAudit(read, 'o1', 's2', 60_001)).toBe(true);
  });
});
