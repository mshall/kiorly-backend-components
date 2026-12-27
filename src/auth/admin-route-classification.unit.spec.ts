import { describe, expect, it } from '@jest/globals';
import {
  bareAdminPathFromRequest,
  classifyAdminRoute,
  isAdministrativeSurface,
  missingRouteKeyDenialPath,
} from './admin-route-classification';
import { canAccessWorkspace, legacyBroadWorkspaceEnabled, LEGACY_BROAD_WORKSPACE_EXCEPTION } from './internal-roles';

describe('admin route classification (fail closed)', () => {
  it('classifies workspace-tagged admin routes', () => {
    expect(classifyAdminRoute('admin/bookings')?.class).toBe('MARKETPLACE');
    expect(classifyAdminRoute('admin/kiorly-plans')?.class).toBe('BUSINESS');
    expect(classifyAdminRoute('admin/kiorly-offers')?.class).toBe('BUSINESS');
    expect(classifyAdminRoute('admin/status/events')?.class).toBe('GLOBAL');
    expect(classifyAdminRoute('admin/support/guest-tickets')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/support/policy/EG')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/payments/control-plane')?.class).toBe('GLOBAL');
    expect(classifyAdminRoute('identity/governance/queues')?.class).toBe('GLOBAL');
  });

  it('marks flags/gates as SHARED (explicit policy, not silent skip)', () => {
    const f = classifyAdminRoute('admin/flags');
    expect(f?.class).toBe('SHARED');
    expect(f?.policy).toMatch(/flagOwner/i);
    expect(classifyAdminRoute('admin/gates')?.class).toBe('SHARED');
  });

  it('marks auth/me and patient surfaces PUBLIC', () => {
    expect(classifyAdminRoute('auth/me')?.class).toBe('PUBLIC');
    expect(isAdministrativeSurface('auth/me')).toBe(false);
    expect(classifyAdminRoute('patient/appointments')?.class).toBe('PUBLIC');
    expect(classifyAdminRoute('identity/me')?.class).toBe('PUBLIC');
    expect(classifyAdminRoute('identity/claims')?.class).toBe('PUBLIC');
    expect(classifyAdminRoute('identity/authorize/product')?.class).toBe('PUBLIC');
    expect(classifyAdminRoute('public/cms/shared/announcement/EG/pilot-notice/html')?.class).toBe('PUBLIC');
  });

  it('keeps identity steward surfaces GLOBAL and shell bootstrap SHARED', () => {
    expect(classifyAdminRoute('identity/governance/queues')?.class).toBe('GLOBAL');
    expect(classifyAdminRoute('identity/ops/queue')?.class).toBe('GLOBAL');
    expect(classifyAdminRoute('admin/internal/me')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/dashboards')?.class).toBe('SHARED');
    const tickets = classifyAdminRoute('admin/internal/control-center/support-tickets');
    expect(tickets?.class).toBe('SHARED');
    expect(tickets?.policy).toMatch(/productScope/i);
    const lookup = classifyAdminRoute('admin/internal/support/lookup');
    expect(lookup?.class).toBe('SHARED');
    expect(lookup?.policy).toMatch(/masked support lookup/i);
    // Sibling CC routes remain GLOBAL (workspace isolation).
    expect(classifyAdminRoute('admin/internal/control-center/jit')?.class).toBe('GLOBAL');
    expect(classifyAdminRoute('admin/internal/control-center/audit-events')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/control-center/audit-events')?.policy).toMatch(/Audit Center/i);
    expect(classifyAdminRoute('admin/internal/control-center/admin-search')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/control-center/admin-search')?.policy).toMatch(/admin search/i);
    expect(classifyAdminRoute('admin/internal/control-center/reporting')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/control-center/reporting/exports')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/control-center/reporting')?.policy).toMatch(/Reporting Center/i);
    expect(classifyAdminRoute('admin/internal/control-center/calendar')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/control-center/calendar/catalogue')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/control-center/calendar')?.policy).toMatch(/Business Calendar/i);
    expect(classifyAdminRoute('admin/internal/control-center/cms')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/control-center/cms/documents')?.class).toBe('SHARED');
    expect(classifyAdminRoute('admin/internal/control-center/cms')?.policy).toMatch(/surface ABAC/i);
    expect(classifyAdminRoute('public/cms-dam/cmsa_1')?.class).toBe('PUBLIC');
    expect(classifyAdminRoute('public/cms-dam/cmsa_1/v/2')?.class).toBe('PUBLIC');
    expect(isAdministrativeSurface('public/cms-dam/cmsa_1')).toBe(false);
  });

  it('returns null for unclassified admin prefixes (fail closed)', () => {
    expect(classifyAdminRoute('admin/totally-unknown-surface-xyz')).toBeNull();
    expect(isAdministrativeSurface('admin/totally-unknown-surface-xyz')).toBe(true);
    expect(classifyAdminRoute('admin/undocumented-export-tool')).toBeNull();
    expect(classifyAdminRoute('identity/undocumented-steward-tool')).toBeNull();
  });

  it('keeps Control Center search under Global admin classification', () => {
    expect(classifyAdminRoute('admin/internal/control-center/search')?.class).toBe('GLOBAL');
    expect(classifyAdminRoute('admin/internal/control-center')?.class).toBe('GLOBAL');
  });

  it('missing route key denies administrative HTTP paths only', () => {
    expect(bareAdminPathFromRequest('/api/v1/admin/bookings?x=1')).toBe('admin/bookings');
    expect(bareAdminPathFromRequest('/patient/appointments')).toBe('patient/appointments');
    expect(missingRouteKeyDenialPath('/api/v1/admin/bookings')).toBe('admin/bookings');
    expect(missingRouteKeyDenialPath('/api/v1/identity/governance/queues')).toBe('identity/governance/queues');
    expect(missingRouteKeyDenialPath('/api/v1/patient/appointments')).toBeNull();
    expect(missingRouteKeyDenialPath('/api/v1/auth/me')).toBeNull();
    expect(missingRouteKeyDenialPath('')).toBeNull();
  });
});

describe('legacy broad workspace exception', () => {
  it('documents owner and env kill switch', () => {
    expect(LEGACY_BROAD_WORKSPACE_EXCEPTION.id).toBe('NX-CC-LEGACY-BROAD-WORKSPACE');
    expect(legacyBroadWorkspaceEnabled({})).toBe(true);
    expect(legacyBroadWorkspaceEnabled({ CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'false' })).toBe(false);
  });

  it('denies cross-workspace when exception is killed', () => {
    const env = { CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'false' };
    expect(canAccessWorkspace(['ops_admin'], 'business', env)).toBe(false);
    expect(canAccessWorkspace(['ops_admin'], 'marketplace', env)).toBe(true);
    expect(canAccessWorkspace(['finance'], 'global', env)).toBe(true); // finance productScope is global
    expect(canAccessWorkspace(['support'], 'global', env)).toBe(false);
    expect(canAccessWorkspace(['growth_admin'], 'business', env)).toBe(false);
  });

  it('classifies the Admin runtime endpoints GLOBAL (E2-T3) and keeps unlisted admin surfaces fail-closed', () => {
    expect(classifyAdminRoute('admin/runtime/status')).toEqual({ class: 'GLOBAL', workspace: 'global' });
    expect(classifyAdminRoute('admin/runtime/dependencies')).toEqual({ class: 'GLOBAL', workspace: 'global' });
    expect(classifyAdminRoute('admin/never-listed/status')).toBeNull();
  });
});
