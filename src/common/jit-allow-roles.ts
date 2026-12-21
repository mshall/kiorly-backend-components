/**
 * R-09: single allow-list for Control Center JIT elevation.
 * Write-time PAM (`ops/control-center-p12` / `control-center-jit`) and use-time
 * `elevatingRolesOf` (`auth/break-glass`) must share this list — lives in the shared
 * kernel so neither module imports the other's internals.
 *
 * Product supers only; never platform_owner, legacy broad, patient or clinical.
 */
export const JIT_ALLOW_ROLES = [
  'marketplace_super_admin',
  'business_super_admin',
] as const;

export type JitAllowRole = (typeof JIT_ALLOW_ROLES)[number];
