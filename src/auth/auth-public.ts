export { AuthSessionService } from './auth-session.service';
export { TOKEN_VERIFIER, JoseTokenVerifier, tokenVerifierProvider } from './token-verifier';
export {
  AUTH_READINESS, AUTH_UNAVAILABLE_CODE, AuthKeyReadiness, AuthKeyWarmup, AuthUnavailableError, isAuthUnavailableError, isKeyUnavailableError, issuerJwksUrls,
} from './auth-readiness';
export type { AuthKeySnapshot, AuthKeyState, AuthKeyWarmupOptions } from './auth-readiness';
export type { TokenVerifier } from './token-verifier';
export { AuthModule } from './auth.module';
export {
  INTERNAL_ROLES, INTERNAL_ROLE_NAMES, DASHBOARDS, dashboardsOf, canOpenDashboard, internalRole, STEP_UP_ROLES,
  BUSINESS_FLAG_PRODUCTS, flagOwner, flagConsoleOf, ownsFlagProduct, flagConsoleTable,
  scopesOf, canAccessWorkspace, isPlatformOwner, productScopeOf, rolesSatisfyNeed, hasForbiddenScopeMix,
  BRAND_WIRE_ALIASES, normalizeBrandKey, brandProductLabel,
  LEGACY_BROAD_WORKSPACE_EXCEPTION, LEGACY_BROAD_WORKSPACE_ROLES, legacyBroadWorkspaceEnabled,
} from './internal-roles';
export { explainEffectiveAccess } from './explain-effective-access';
export type { EffectiveAccessExplanation, WorkspaceGrant } from './explain-effective-access';
export { workspaceForApiRoute, workspaceForOpsPath } from './control-center-workspaces';
export type { Brand, DashboardKey, InternalRole, FlagConsole, ProductScope } from './internal-roles';
/** P0 §7.1–7.2 assignment-scoped evaluation (no product×country×vertical Cartesian expansion). */
export {
  CONTROL_CENTER_VERTICALS,
  SCOPE_WILDCARD,
  allowedMarketsForAssignments,
  assignmentAllows,
  assignmentFromJitScope,
  assignmentsFromLegacyRoles,
  classifyRoleAssignmentClaim,
  effectiveRolesForClaimState,
  evaluateAssignmentAccess,
  isAssignmentEffective,
  marketsForProductVertical,
  marketsFromAnyAssignment,
  parseRoleAssignmentClaims,
  resolveRoleAssignments,
  resolveRoleAssignmentsDetailed,
  rolesFromAssignments,
  rolesInContext,
  unauthorizedCartesianMixes,
} from './assignments-public';
export type {
  AssignmentClaimState,
  AssignmentEvalContext,
  AssignmentEvalResult,
  AssignmentStatus,
  ControlCenterVertical,
  RoleAssignment,
  AbacActionContext,
  AbacDecision,
  ScopeDimension,
  SessionObligation,
} from './assignments-public';
export {
  ALL_ABAC_DIMENSIONS,
  QUERY_SCOPE_DIMENSIONS,
  OBLIGATION_DIMENSIONS,
  assertDimensionCatalogIntegrity,
  assertNoSilentRestrictionDrop,
  evaluateAbacAccess,
  unauthorizedExtendedCartesianMixes,
} from './assignments-public';
export { routeKeyOf } from './kiorly-roles';
export {
  FINANCE_SCOPES, canFinance, financeDecision, financeDecisionForPrincipal, financeGrantOf, financeScopeForApiRoute, financeScopesOf,
} from './finance-scopes';

export type { FinanceAccess, FinanceGrant, FinanceScope } from './finance-scopes';

// Control Center helpers consumed by ops through this facade (no deep ops -> auth imports).
export * from './control-center-enablement';
export * from './control-center-jit';
// A0G-06 P1a: the jit-grant-owner envelope verifier needs the elevatable-role predicate (additive, no deep auth import).
export { isElevatableRole } from './break-glass';
export * from './control-center-p12-core';
export { isControlCenterKillSwitchPath } from './control-center-kill-switch-path';
export { allowedMarketsForAssignmentsEnv } from './control-center-markets-env';
