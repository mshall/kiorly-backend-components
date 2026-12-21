/**
 * Nest-free façade for P0 §7.1–7.2 assignment-scoped authorization helpers.
 * Unit tests and ops Nest-free modules (tickets / resource-scope) import here —
 * never through auth-public, which re-exports AuthSessionService / AuthModule.
 */
export {
  CONTROL_CENTER_VERTICALS,
  FAIL_CLOSED_CLAIM_STATES,
  SCOPE_WILDCARD,
  allowedMarketsForAssignments,
  assignmentAllows,
  assignmentCoversProduct,
  assignmentDimensionRestricted,
  assignmentFromJitScope,
  assignmentsFromLegacyRoles,
  classifyRoleAssignmentClaim,
  effectiveRolesForClaimState,
  evaluateAssignmentAccess,
  isAssignmentEffective,
  isFailClosedClaimState,
  marketsForProductVertical,
  marketsFromAnyAssignment,
  parseRoleAssignmentClaims,
  resolveRoleAssignments,
  resolveRoleAssignmentsDetailed,
  rolesFromAssignments,
  rolesInContext,
  unauthorizedCartesianMixes,
} from './scoped-role-assignments';
export type {
  AssignmentClaimError,
  AssignmentClaimResolution,
  AssignmentClaimState,
  AssignmentEvalContext,
  AssignmentEvalResult,
  AssignmentSource,
  AssignmentStatus,
  ControlCenterVertical,
  ResolvedRoleAssignments,
  RoleAssignment,
} from './scoped-role-assignments';

/** SEC-01 full-dimensional ABAC catalog + action/obligation helpers (Nest-free). */
export {
  ALL_ABAC_DIMENSIONS,
  DIMENSION_PLANE,
  META_EVAL_DIMENSIONS,
  OBLIGATION_DIMENSIONS,
  QUERY_SCOPE_DIMENSIONS,
  SCOPE_DIMENSIONS,
  assertDimensionCatalogIntegrity,
  assertNoSilentRestrictionDrop,
  assignmentToQueryTuple,
  evaluateAbacAccess,
  isRestrictedList,
  obligationsFromAssignment,
  unauthorizedExtendedCartesianMixes,
  unenforceableRestrictedDimensions,
} from '../common/abac-dimensions';
export type {
  AbacActionContext,
  AbacDecision,
  AbacDenyReason,
  DimensionPlane,
  ObligationDimension,
  QueryScopeDimension,
  ScopeDimension,
  SessionObligation,
} from '../common/abac-dimensions';
