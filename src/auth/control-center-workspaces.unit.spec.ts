import { describe, expect, it } from '@jest/globals';
import {
  canAccessWorkspace,
  dashboardsOf,
  hasForbiddenScopeMix,
  INTERNAL_ROLES,
  productScopeOf,
  rolesSatisfyNeed,
  scopesOf,
} from './internal-roles';
import { workspaceForApiRoute, workspaceForOpsPath, OPS_PATH_WORKSPACE } from './control-center-workspaces';

describe('Control Center product scopes', () => {
  it('assigns productScope to every internal role', () => {
    for (const r of INTERNAL_ROLES) {
      expect(['global', 'marketplace', 'business']).toContain(r.productScope);
      expect(productScopeOf(r.role)).toBe(r.productScope);
    }
  });

  it('platform_owner and legacy super_admin are global break-glass', () => {
    expect(canAccessWorkspace(['platform_owner'], 'marketplace')).toBe(true);
    expect(canAccessWorkspace(['platform_owner'], 'business')).toBe(true);
    expect(canAccessWorkspace(['super_admin'], 'global')).toBe(true);
    expect(dashboardsOf(['platform_owner']).length).toBe(16);
    expect(dashboardsOf(['super_admin']).length).toBe(16);
  });

  it('marketplace_super_admin cannot access business workspace', () => {
    expect(canAccessWorkspace(['marketplace_super_admin'], 'marketplace')).toBe(true);
    expect(canAccessWorkspace(['marketplace_super_admin'], 'business')).toBe(false);
    expect(canAccessWorkspace(['marketplace_super_admin'], 'global')).toBe(false);
    expect(dashboardsOf(['marketplace_super_admin']).every((d) => d.brand === 'marketplace')).toBe(true);
  });

  it('business_super_admin cannot access marketplace workspace', () => {
    expect(canAccessWorkspace(['business_super_admin'], 'business')).toBe(true);
    expect(canAccessWorkspace(['business_super_admin'], 'marketplace')).toBe(false);
    expect(canAccessWorkspace(['business_super_admin'], 'global')).toBe(false);
    expect(dashboardsOf(['business_super_admin']).every((d) => d.brand === 'kiorly')).toBe(true);
  });

  it('legacy ops_admin may enter every workspace while exception enabled (OpsOnly parity)', () => {
    expect(canAccessWorkspace(['ops_admin'], 'marketplace')).toBe(true);
    expect(canAccessWorkspace(['ops_admin'], 'business')).toBe(true);
    expect(canAccessWorkspace(['ops_admin'], 'global')).toBe(true);
    expect(canAccessWorkspace(['ops_admin'], 'business', { CONTROL_CENTER_LEGACY_BROAD_WORKSPACE: 'false' })).toBe(false);
  });

  it('refuses mixed marketplace + Business families without break-glass', () => {
    expect(hasForbiddenScopeMix(['marketplace_super_admin', 'kiorly_ops'])).toBe(true);
    expect(hasForbiddenScopeMix(['ops_admin', 'kiorly_admin'])).toBe(true);
    expect(hasForbiddenScopeMix(['business_super_admin', 'kiorly_ops'])).toBe(false);
    expect(hasForbiddenScopeMix(['platform_owner', 'kiorly_ops'])).toBe(false);
  });

  it('rolesSatisfyNeed maps Control Center supers onto legacy super_admin needs', () => {
    expect(rolesSatisfyNeed(['marketplace_super_admin'], ['super_admin'], 'marketplace')).toBe(true);
    expect(rolesSatisfyNeed(['business_super_admin'], ['super_admin'], 'business')).toBe(true);
    expect(rolesSatisfyNeed(['marketplace_super_admin'], ['super_admin'], 'business')).toBe(false);
    expect(rolesSatisfyNeed(['marketplace_super_admin'], ['super_admin'], 'global')).toBe(false);
    expect(rolesSatisfyNeed(['business_super_admin'], ['super_admin'], 'global')).toBe(false);
    expect(rolesSatisfyNeed(['platform_owner'], ['super_admin'], 'business')).toBe(true);
    expect(rolesSatisfyNeed(['platform_owner'], ['super_admin'], 'global')).toBe(true);
  });

  it('Scenario D/L: marketplace ops scope does not satisfy Business or Global super needs', () => {
    expect(rolesSatisfyNeed(['ops_admin'], ['super_admin'], 'business')).toBe(false);
    expect(rolesSatisfyNeed(['ops_admin'], ['super_admin'], 'global')).toBe(false);
    expect(canAccessWorkspace(['marketplace_super_admin'], 'business')).toBe(false);
    expect(canAccessWorkspace(['business_super_admin'], 'marketplace')).toBe(false);
    // Multi-role must not combine into cross-product when families mix (Scenario L)
    expect(hasForbiddenScopeMix(['marketplace_super_admin', 'kiorly_ops'])).toBe(true);
  });

  it('Scenario C: workspace tags keep Marketplace vs Business routes distinct', () => {
    expect(workspaceForApiRoute('admin/bookings')).toBe('marketplace');
    expect(workspaceForApiRoute('admin/kiorly-plans')).toBe('business');
    expect(workspaceForApiRoute('admin/internal/control-center/commercial-management/overview')).toBe('business');
    expect(workspaceForApiRoute('admin/internal/control-center/activity-policies')).toBe('business');
    expect(workspaceForApiRoute('admin/internal/control-center/provider-followups/rules')).toBe('business');
    expect(workspaceForApiRoute('admin/internal/control-center/provider-acquisition/prospects')).toBe('business');
    // R10-20 / R11-05 follow-ups (and CRM / activity policies) stay Business — not global catch-all
    expect(workspaceForApiRoute('admin/internal/control-center/provider-followups/evaluate')).toBe('business');
    expect(workspaceForApiRoute('admin/internal/control-center/provider-followups/simulate')).toBe('business');
    expect(workspaceForApiRoute('admin/internal/control-center/provider-acquisition')).toBe('business');
    expect(workspaceForApiRoute('admin/internal/control-center/activity-policies')).toBe('business');
    // flags/gates intentionally untagged at workspace map — classified SHARED via admin-route-classification
    expect(workspaceForApiRoute('admin/flags')).toBeUndefined();
    expect(workspaceForApiRoute('admin/gates')).toBeUndefined();
  });

  it('scopesOf collects unique workspaces', () => {
    expect(scopesOf(['finance', 'hr']).sort()).toEqual(['global']);
    expect(scopesOf(['ops_admin', 'marketing']).sort()).toEqual(['marketplace']);
  });
});

describe('Control Center workspace catalogue', () => {
  it('tags core API prefixes', () => {
    expect(workspaceForApiRoute('admin/payments/control-plane')).toBe('global');
    expect(workspaceForApiRoute('admin/flags')).toBeUndefined();
    expect(workspaceForApiRoute('admin/growth/campaigns')).toBe('marketplace');
    expect(workspaceForApiRoute('admin/kiorly-plans')).toBe('business');
    expect(workspaceForApiRoute('admin/bookings/today')).toBe('marketplace');
    expect(workspaceForApiRoute('identity/governance/queues')).toBe('global');
  });

  it('tags ops console paths used by the shell', () => {
    expect(workspaceForOpsPath('/pay-control')).toBe('global');
    expect(workspaceForOpsPath('/bookings')).toBe('marketplace');
    expect(workspaceForOpsPath('/providers')).toBe('business');
    expect(workspaceForOpsPath('/growth/campaigns')).toBe('marketplace');
    expect(workspaceForOpsPath('/control-center/patient-accounts')).toBe('marketplace');
    expect(workspaceForApiRoute('admin/internal/control-center/patient-accounts/lookup')).toBe('marketplace');
    expect(workspaceForApiRoute('admin/internal/control-center/support-tickets')).toBe('global');
  });

  it('lists required ops prefixes without duplicates', () => {
    const paths = OPS_PATH_WORKSPACE.map(([p]) => p);
    expect(new Set(paths).size).toBe(paths.length);
    for (const required of ['/home', '/executive', '/control-center/migration', '/bookings', '/providers', '/pay-control', '/kiorly-plans']) {
      expect(paths).toContain(required);
    }
    // /flags intentionally untagged (flagOwner console, not workspace)
    expect(paths).not.toContain('/flags');
  });

  // D-admin-single-origin: the stable entry routes only select a view; they are never an API route and grant nothing.
  it('tags the three stable workspace entry routes and none of them as an API route', () => {
    expect(workspaceForOpsPath('/global')).toBe('global');
    expect(workspaceForOpsPath('/marketplace')).toBe('marketplace');
    expect(workspaceForOpsPath('/business')).toBe('business');
    expect(workspaceForOpsPath('/business/anything')).toBe('business');
    for (const route of ['global', 'marketplace', 'business']) expect(workspaceForApiRoute(route)).toBeUndefined();
  });
});
