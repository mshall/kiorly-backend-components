import { describe, expect, it } from '@jest/globals';
import {
  ALL_IDENTITY_PROVIDER_PERMISSIONS,
  assertMarketplaceDoesNotAutoGetIdpPerms,
  hasIdentityProviderPermission,
  IDENTITY_PROVIDER_PERMISSIONS,
  IDP_PROVIDER_OPS_ROLES,
  ROLES_WITHOUT_IMPLICIT_IDP_PROVIDER_PERMS,
} from './idp-provider-permissions';
import { DEFAULT_IDP_OPERATING_MODE, isValidModeTransition, resolvePrimaryProvider } from './idp-provider-contract';
import { idpOpsCapabilities, identityProviderOpsEnabled } from './idp-provider-ops';

describe('IDP-06 identity.provider permissions (Marketplace adaptation)', () => {
  it('documents adapted permission keys', () => {
    expect(IDENTITY_PROVIDER_PERMISSIONS.READ).toBe('identity.provider.read');
    expect(IDENTITY_PROVIDER_PERMISSIONS.CONFIGURE).toBe('identity.provider.configure');
    expect(IDENTITY_PROVIDER_PERMISSIONS.VALIDATE).toBe('identity.provider.validate');
    expect(IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_PLAN).toBe('identity.provider.migration.plan');
    expect(IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_APPLY).toBe('identity.provider.migration.apply');
    expect(IDENTITY_PROVIDER_PERMISSIONS.ROLLBACK_EXECUTE).toBe('identity.provider.rollback.execute');
    expect(IDENTITY_PROVIDER_PERMISSIONS.AUDIT_READ).toBe('identity.provider.audit.read');
    expect(IDENTITY_PROVIDER_PERMISSIONS.RECOVERY).toBe('identity.provider.recovery');
    expect(ALL_IDENTITY_PROVIDER_PERMISSIONS.length).toBeGreaterThanOrEqual(9);
  });

  it('grants steward and platform break-glass', () => {
    expect(
      hasIdentityProviderPermission({ roles: ['identity_provider_steward'] }, IDENTITY_PROVIDER_PERMISSIONS.CONFIGURE),
    ).toBe(true);
    expect(
      hasIdentityProviderPermission({ roles: ['platform_owner'] }, IDENTITY_PROVIDER_PERMISSIONS.MIGRATION_APPLY),
    ).toBe(true);
    expect(
      hasIdentityProviderPermission({ roles: ['super_admin'] }, IDENTITY_PROVIDER_PERMISSIONS.ROLLBACK_EXECUTE),
    ).toBe(true);
  });

  it('does not auto-grant to marketplace_super_admin or business_super_admin', () => {
    for (const permission of ALL_IDENTITY_PROVIDER_PERMISSIONS) {
      expect(hasIdentityProviderPermission({ roles: ['marketplace_super_admin'] }, permission)).toBe(false);
      expect(hasIdentityProviderPermission({ roles: ['business_super_admin'] }, permission)).toBe(false);
    }
    expect(() => assertMarketplaceDoesNotAutoGetIdpPerms()).not.toThrow();
    expect(ROLES_WITHOUT_IMPLICIT_IDP_PROVIDER_PERMS).toContain('marketplace_super_admin');
    expect(IDP_PROVIDER_OPS_ROLES).not.toContain('marketplace_super_admin');
    expect(IDP_PROVIDER_OPS_ROLES).not.toContain('business_super_admin');
  });

  it('exposes caller capabilities false for product supers', () => {
    const caps = idpOpsCapabilities({ roles: ['marketplace_super_admin'] });
    expect(caps.read).toBe(false);
    expect(caps.configure).toBe(false);
    expect(caps.migrationApply).toBe(false);
  });

  it('defaults the IdP ops feature flag OFF', () => {
    expect(identityProviderOpsEnabled({})).toBe(false);
    expect(identityProviderOpsEnabled({ CONTROL_CENTER_IDENTITY_PROVIDERS_ENABLED: 'true' })).toBe(true);
  });
});

describe('IDP-04 mode projection seam (mirrored)', () => {
  it('keeps Cognito continuation as default and rejects direct cutover', () => {
    expect(DEFAULT_IDP_OPERATING_MODE).toBe('COGNITO_ONLY');
    expect(resolvePrimaryProvider('COGNITO_ONLY')).toBe('cognito');
    expect(isValidModeTransition('COGNITO_ONLY', 'KEYCLOAK_ONLY')).toBe(false);
    expect(isValidModeTransition('COGNITO_ONLY', 'COEXISTENCE')).toBe(true);
  });
});
