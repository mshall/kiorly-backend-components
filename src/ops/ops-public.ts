export {
  allowedMarketsForRoles,
  assertMarketAllowed,
  deploymentSupportedMarkets,
  shouldEnforceCountryScope,
} from './control-center-p12';
export {
  RESOURCE_PRODUCT,
  SCOPE_NONE,
  assertRowMarketInScope,
  filterRowsByMarkets,
  marketScopeWhere,
  resolveResourceMarkets,
  resourceFamilyAllowedByRoles,
  resourceScopeFor,
  resourceScopeTuplesFor,
  allowedMarketsForPrincipal,
  providerScopeWhere,
  PROVIDER_SCOPE_FIELDS,
} from './control-center-resource-scope';
export type { ResourceFamily, ResourceProductScope, ResourceScope, ResourceTupleScope } from './control-center-resource-scope';
export {
  CONTROL_CENTER_EXPORT_TTL_HOURS,
  CONTROL_CENTER_EXPORT_TTL_MS,
  buildExportAuditMetadata,
  clearExportArtifactsForTests,
  exportExpiresAt,
  exportSizeClass,
  getExportArtifact,
  isExportExpired,
  issueExportDownloadToken,
  newExportId,
  putExportArtifact,
  revokeExportArtifact,
  revokeExportArtifactsForActor,
  verifyExportDownloadToken,
} from './control-center-export-ttl';
export type {
  ExportArtifact,
  ExportAuditMetadata,
  ExportDownloadOutcome,
  ExportSizeClass,
  ExportTokenCheck,
  SignedExportClaims,
} from './control-center-export-ttl';
export {
  CONTROL_CENTER_EXPORT_STORAGE_PREFIX,
  durableExportStorageEnabled,
  exportArtifactStorageKey,
} from './control-center-export-durable';
export type { DurableExportMeta } from './control-center-export-durable';
export {
  SUPPORT_SLA_DUE_MS,
  normalizeSupportPriority,
  supportAgeBucket,
  supportDueAt,
  supportSlaSummary,
} from './control-center-support-sla';
export type { SupportAgeBucket, SupportPriority } from './control-center-support-sla';
export {
  REPORTING_ENABLE_ENV,
  REPORT_DOMAINS,
  REPORT_DOMAIN_CATALOGUE,
  catalogueForPrincipal,
  revalidateReportAuth,
  reportingDenial,
  reportingEnabled,
  shouldDiscloseScheduled,
} from './control-center-reporting';
export type { ReportDomain, ReportDomainDef } from './control-center-reporting';
export {
  BUSINESS_CALENDAR_ENABLE_ENV,
  businessCalendarDenial,
  businessCalendarEnabled,
  calendarScopeFor,
  calendarWindow,
  parseCalendarQuery,
  resolveCalendarFilters,
} from './control-center-business-calendar';
export {
  CONTROL_CENTER_EXPORT_RETENTION_HOURS,
  authorizeExportDownload,
  csvCell,
  planExportRequest,
  planRevokeExport,
  sealGeneratedExport,
  toCsv,
} from './control-center-secure-export';
export {
  damPublicDeliveryEligible,
  damPublicImageSrcAllowed,
  damResolvePublicDeliveryUrl,
} from './control-center-cms-dam-delivery';
export { controlCenterEnabled } from './control-center-enablement';
export { assertControlCenterCapability } from './control-center-enablement-guard';
export { isControlCenterKillSwitchPath } from './control-center-ao';
export { jitActiveGrantQuery, resolveActiveJitRoles } from './control-center-jit';
export {
  assertPatientLookupRef,
  buildMaskedPatientAccountCard,
  canAccessPatientAccountAdmin,
  type MaskedPatientAccountCard,
} from './control-center-patient-admin';
export {
  TICKET_SCOPE_FIELDS,
  assertTicketInScope,
  ticketScopeFor,
  ticketScopeWhere,
} from './control-center-tickets';
export type { TicketScope } from './control-center-tickets';
export {
  SUPPORT_RECURRENCE_POLICY,
  SUPPORT_RECURRENCE_THRESHOLD,
  SUPPORT_RECURRENCE_WINDOW_DAYS,
  SUPPORT_ROOT_CAUSE_CATEGORIES,
  SUPPORT_ROOT_CAUSE_TAXONOMY,
  SUPPORT_ROOT_CAUSE_TAXONOMY_VERSION,
  SUPPORT_ROOT_CAUSES,
  assessSupportRecurrence,
  isDefectLinkableSupportRootCause,
  normalizeSupportRootCauseInput,
  supportRecurrenceWindowStart,
  supportRootCauseByCode,
  validateSupportRootCauseCode,
} from './support-root-cause';
export type {
  SupportRecurrenceAssessment,
  SupportRootCauseCategory,
  SupportRootCauseDefinition,
  SupportRootCauseValidation,
} from './support-root-cause';
export {
  SUPPORT_ACTIVE_STATUSES,
  SUPPORT_DEFLECTION_REQUIRED_EVIDENCE,
  SUPPORT_RESOLVED_STATUSES,
  SUPPORT_SATISFACTION_MIN_RESPONSES,
  SUPPORT_SATISFACTION_SCALE,
  SUPPORT_SEASONALITY_REQUIRED_EVIDENCE,
  SUPPORT_STAFFING_CAPACITY_REQUIRED_EVIDENCE,
  SUPPORT_WORKLOAD_DEFINITION_VERSION,
  SUPPORT_WORKLOAD_MIN_RESOLVED_SAMPLE,
  SUPPORT_WORKLOAD_POLICY,
  SUPPORT_WORKLOAD_ROW_LIMIT,
  isSupportTicketActiveStatus,
  isSupportTicketReopen,
  isSupportTicketResolvedStatus,
  measureSupportWorkload,
  normalizeSupportTicketStatus,
  supportCapacityEvidenceBlocks,
} from './support-workload';
export type {
  MeasureSupportWorkloadOptions,
  SupportActualWorkload,
  SupportDeflectionEvidence,
  SupportReopenMeasure,
  SupportResolutionQualityMeasure,
  SupportSatisfactionMeasure,
  SupportSeasonalityEvidence,
  SupportStaffingCapacityEvidence,
  SupportWorkloadAssigneeCounts,
  SupportWorkloadMetricStatus,
  SupportWorkloadQueueCounts,
  SupportWorkloadReport,
  SupportWorkloadTicket,
} from './support-workload';

/**
 * Assignment-scoped evaluators (P0 §7.1–7.2). Authority lives in auth; ops re-exports for
 * services that already depend on ops-public. Prefer product/vertical-bound market helpers.
 */
export {
  allowedMarketsForAssignments,
  assignmentAllows,
  assignmentFromJitScope,
  evaluateAssignmentAccess,
  marketsForProductVertical,
  resolveRoleAssignments,
} from '../auth/auth-public';
export type { RoleAssignment, AssignmentEvalContext } from '../auth/auth-public';

import { allowedMarketsForAssignments as assignmentMarkets } from '../auth/assignments-public';
import type { RoleAssignment } from '../auth/assignments-public';
import { deploymentSupportedMarkets } from './control-center-p12';

/** Env-aware wrapper: intersects assignment markets with CONTROL_CENTER_MARKETS. */
export function allowedMarketsForAssignmentsEnv(
  assignments: readonly RoleAssignment[],
  opts: { product?: string; vertical?: string | null; env?: NodeJS.ProcessEnv; now?: Date } = {},
): string[] {
  return assignmentMarkets(assignments, {
    product: opts.product,
    vertical: opts.vertical,
    deploymentMarkets: deploymentSupportedMarkets(opts.env),
    now: opts.now,
  });
}
export { ControlCenterEmergencyModule } from './control-center-emergency.module';
export { CONTROL_CENTER_EMERGENCY_GATES, CONTROL_CENTER_EMERGENCY_UNGATED, type EmergencyGate } from './control-center-emergency-gates';
