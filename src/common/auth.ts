import { createParamDecorator, ExecutionContext, SetMetadata } from '@nestjs/common';
/** Type-only: erased at emit — avoids a runtime common↔auth cycle while unifying with RoleAssignment. */
import type { AssignmentClaimState, RoleAssignment } from '../auth/assignments-public';

export const IS_PUBLIC = 'kx:public';
export const ROLES_KEY = 'kx:roles';
export const Public = () => SetMetadata(IS_PUBLIC, true);
/** Any-of role requirement (kx_roles claim). */
export const Roles = (...roles: string[]) => SetMetadata(ROLES_KEY, roles);
/** Ops readers: department ops + Control Center supers (workspace gate still applies). */
export const OPS_ROLES = ['ops_admin', 'super_admin', 'platform_owner', 'marketplace_super_admin', 'business_super_admin'];
export const OpsOnly = () => Roles(...OPS_ROLES);
/** Privileged writes: legacy super_admin plus Control Center supers (API workspace tag enforces isolation). */
export const SUPER_ADMIN_ROLES = ['super_admin', 'platform_owner', 'marketplace_super_admin', 'business_super_admin'];
export const SuperAdminOnly = () => Roles(...SUPER_ADMIN_ROLES);
/** KA-10 step-up: the route needs a token with acr=urn:kiorly:acr:mfa and auth_time within STEP_UP_MAX_AGE_S (401 STEP_UP_REQUIRED otherwise). */
export const STEP_UP_KEY = 'kx:step-up';
export const STEP_UP_ACR = 'urn:kiorly:acr:mfa';
export const STEP_UP_MAX_AGE_S = 300;
export const StepUp = () => SetMetadata(STEP_UP_KEY, true);
/** Tolerated difference between Passport's clock and ours for an `auth_time` slightly ahead of now. */
export const STEP_UP_CLOCK_SKEW_S = 60;

/**
 * The one definition of "fresh MFA step-up", from signed token claims only: the MFA acr, `mfa` in amr, and an `auth_time` in epoch SECONDS
 * that is neither older than the window nor in the future beyond the clock skew (so a milliseconds value or a forward-dated token fails).
 */
export function isFreshStepUp(user: Pick<AuthUser, 'acr' | 'amr' | 'authTime'>, nowMs = Date.now()): boolean {
  const at = user.authTime;
  if (user.acr !== STEP_UP_ACR || !user.amr?.includes('mfa') || typeof at !== 'number' || !Number.isFinite(at) || at <= 0) return false;
  const age = nowMs / 1000 - at;
  return age <= STEP_UP_MAX_AGE_S && age >= -STEP_UP_CLOCK_SKEW_S;
}

/** @deprecated Alias kept for any external references; prefer RoleAssignment. */
export type AuthRoleAssignment = RoleAssignment;

export interface AuthUser {
  sub: string;
  roles: string[];
  /**
   * The one canonical seat list (R-06 / R-10 / CC-SUP-004): structured `kx_role_assignments`
   * seats, or seats synthesized from flat `kx_roles` only when the claim is absent, plus active
   * JIT seats (each keeps its grant scope). Country / product / org / tenant ABAC and finance
   * scopes read this — never the flat `roles` union — whenever it is set.
   */
  assignments?: RoleAssignment[];
  /** True when `assignments` came from a Passport `kx_role_assignments` claim (false ⇒ synthesized from flat `kx_roles`). */
  assignmentsFromClaim?: boolean;
  phone?: string;
  email?: string;
  /** `email_verified` claim of the Passport token, true only when explicitly true. */
  emailVerified?: boolean;
  name?: string;
  locale?: string;
  sid?: string;
  clientId?: string;
  /** `acr` and `auth_time` of the Passport token (KA-10 step-up). */
  acr?: string;
  amr?: string[];
  authTime?: number;
  /**
   * CC-SUP-003: state of the `kx_role_assignments` claim. Anything other than LEGACY_ABSENT /
   * STRUCTURED_VALID means the token holds no internal role and no seat (fail closed).
   */
  assignmentClaimState?: AssignmentClaimState;
}

export const CurrentUser = createParamDecorator((_d: unknown, ctx: ExecutionContext): AuthUser => ctx.switchToHttp().getRequest().user);
