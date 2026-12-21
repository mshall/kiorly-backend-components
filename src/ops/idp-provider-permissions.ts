/**
 * Identity provider permission keys for Control Center IDP-05 / IDP-06.
 *
 * Adapted naming (Marketplace Control Center) ↔ Passport `@kiorly/idp-provider` (Account):
 *   identity.provider.read            ↔ identity.provider.view
 *   identity.provider.configure       ↔ identity.provider.configure
 *   identity.provider.validate        ↔ (CC validate / health readiness; Account health.read + validation)
 *   identity.provider.migration.plan  ↔ identity.provider.migrate.plan
 *   identity.provider.migration.apply ↔ identity.provider.migrate.apply
 *   identity.provider.rollback.plan   ↔ (CC split of identity.provider.rollback)
 *   identity.provider.rollback.execute↔ identity.provider.rollback
 *   identity.provider.audit.read      ↔ (CC audit surface; Account has no dedicated key yet)
 *   identity.provider.recovery        ↔ identity.provider.recovery (FINAL-GAP-07 / IDP-10 / IDP-L)
 *
 * Marketplace / Business super admins must NOT auto-get these powers.
 * Grant path: explicit `identity_provider_steward` or platform_owner / Passport super_admin break-glass.
 */

export const IDENTITY_PROVIDER_PERMISSIONS = {
  READ: 'identity.provider.read',
  CONFIGURE: 'identity.provider.configure',
  VALIDATE: 'identity.provider.validate',
  MIGRATION_PLAN: 'identity.provider.migration.plan',
  MIGRATION_APPLY: 'identity.provider.migration.apply',
  ROLLBACK_PLAN: 'identity.provider.rollback.plan',
  ROLLBACK_EXECUTE: 'identity.provider.rollback.execute',
  AUDIT_READ: 'identity.provider.audit.read',
  /** FINAL-GAP-07: admin lockout prevention / recovery preflight (Passport SoR). */
  RECOVERY: 'identity.provider.recovery',
} as const;

export type IdentityProviderPermission =
  (typeof IDENTITY_PROVIDER_PERMISSIONS)[keyof typeof IDENTITY_PROVIDER_PERMISSIONS];

export const ALL_IDENTITY_PROVIDER_PERMISSIONS: readonly IdentityProviderPermission[] = Object.values(
  IDENTITY_PROVIDER_PERMISSIONS,
);

/** Roles that may receive identity.provider.* (not automatic for product supers). */
export const IDENTITY_PROVIDER_STEWARD_ROLES = [
  'identity_provider_steward',
  'super_admin',
  'platform_owner',
] as const;

/**
 * Roles that must NOT inherit identity.provider.* merely by holding the seat.
 * Control Center Marketplace / Business super admins stay out of IdP cutover.
 */
export const ROLES_WITHOUT_IMPLICIT_IDP_PROVIDER_PERMS = [
  'marketplace_super_admin',
  'business_super_admin',
  'ops_admin',
  'kiorly_admin',
  'kiorly_ops',
  'patient',
] as const;

export type IdpPrincipal = { roles: readonly string[]; permissions?: readonly string[] };

/**
 * True only with an explicit permission key or an IdP steward / platform break-glass role.
 * `marketplace_super_admin` / `business_super_admin` alone is never enough.
 */
export function hasIdentityProviderPermission(
  principal: IdpPrincipal,
  permission: IdentityProviderPermission,
): boolean {
  const perms = new Set(principal.permissions ?? []);
  if (perms.has(permission)) return true;

  const roles = new Set(principal.roles);
  // Explicit deny for product supers even if a future allow-list accidentally widens.
  if (
    (roles.has('marketplace_super_admin') || roles.has('business_super_admin')) &&
    !IDENTITY_PROVIDER_STEWARD_ROLES.some((r) => roles.has(r))
  ) {
    return false;
  }

  const isSteward = IDENTITY_PROVIDER_STEWARD_ROLES.some((r) => roles.has(r));
  if (!isSteward) return false;
  return ALL_IDENTITY_PROVIDER_PERMISSIONS.includes(permission);
}

/** Roles allowed on Nest `@Roles` for IdP provider ops routes (defence in depth still re-checks permissions). */
export const IDP_PROVIDER_OPS_ROLES: readonly string[] = [...IDENTITY_PROVIDER_STEWARD_ROLES];

export function assertMarketplaceDoesNotAutoGetIdpPerms(): void {
  for (const role of ['marketplace_super_admin', 'business_super_admin'] as const) {
    for (const permission of ALL_IDENTITY_PROVIDER_PERMISSIONS) {
      const allowed = hasIdentityProviderPermission({ roles: [role] }, permission);
      if (allowed) {
        throw new Error(`${role} must not auto-receive ${permission}`);
      }
    }
  }
}
