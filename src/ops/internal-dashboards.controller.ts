import { Body, Controller, Get, Headers, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles, StepUp, SUPER_ADMIN_ROLES } from '../common/auth';
import { InternalDashboardsService } from './internal-dashboards.service';
import { ControlCenterP12Service } from './control-center-p12.service';
import { ControlCenterJitService } from './control-center-jit.service';
import { ControlCenterClinicalDenyService } from './control-center-clinical-deny.service';
import { ControlCenterPatientAdminService } from './control-center-patient-admin.service';
import { ControlCenterSeatAssignmentApplyService } from './control-center-seat-assignment-apply.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };
/** Every internal role reaches `me` and its own dashboards (scoped roles through their allow-list, auth/internal-roles.ts); the service decides which dashboard. */
const ANY_INTERNAL = [...SUPER_ADMIN_ROLES, 'ops_admin', 'finance', 'support', 'growth_admin', 'passport_ops_identity', 'passport_ops_privacy', 'passport_ops_integration'];
const HR = [...SUPER_ADMIN_ROLES]; // hr / kiorly_hr reach these through their allow-lists (deny by default)
/**
 * Support tickets: every product's support seat reaches the routes; isolation is row ABAC on ticket.productScope + market (control-center-tickets.ts).
 * SUPER_ADMIN_ROLES = platform_owner, legacy super_admin, marketplace_super_admin, business_super_admin. kiorly_support is listed for clarity;
 * as a Kiorly role the guard decides it by its CC_SUPPORT allow-list.
 */
const SUPPORT = [...SUPER_ADMIN_ROLES, 'support', 'ops_admin', 'kiorly_support'];
/** Marketplace patient-account admin — excludes Business seats (business_super_admin / kiorly_support). */
const PATIENT_ACCOUNT_ADMIN = ['platform_owner', 'super_admin', 'marketplace_super_admin', 'support', 'ops_admin'] as const;

@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal')
export class InternalDashboardsController {
  constructor(
    private readonly svc: InternalDashboardsService,
    private readonly p12: ControlCenterP12Service,
    private readonly jit: ControlCenterJitService,
    private readonly clinicalDeny: ControlCenterClinicalDenyService,
    private readonly patientAdmin: ControlCenterPatientAdminService,
    private readonly seatApply: ControlCenterSeatAssignmentApplyService,
  ) {}

  @Roles(...ANY_INTERNAL) @Get('me') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Internal roles of the caller, the dashboards they may open (per brand) and whether their step-up is fresh' })
  me(@CurrentUser() u: AuthUser) { return this.svc.me(u); }

  @Roles(...ANY_INTERNAL) @Get('dashboards/:key') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'One role dashboard (operations, marketing, sales, finance, legal, hr, support, access-review): aggregates only, no patient data; every view is audited' })
  dashboard(@CurrentUser() u: AuthUser, @Param('key') key: string, @Query('brand') brand?: string) { return this.svc.dashboard(u, key, brand); }

  @Roles(...HR) @Get('staff') @ApiOkResponse(ARR) @ApiOperation({ summary: 'Internal staff directory of one brand (HR, super admin)' })
  staff(@CurrentUser() u: AuthUser, @Query('brand') brand: string) { return this.svc.listStaff(u, brand); }

  @Roles(...SUPER_ADMIN_ROLES) @Get('control-center/migration-preview') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Control Center SEC-04: dry-run inventory + structured assignment bindings for legacy roles (no writes; Passport MAPR apply remains separate; does not flip LEGACY_BROAD)' })
  migrationPreview(@CurrentUser() u: AuthUser) { return this.svc.controlCenterMigrationPreview(u); }

  @Roles(...SUPER_ADMIN_ROLES) @StepUp() @Post('control-center/seat-assignments/apply') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'CLOSE-001: project structured CC seats under a Passport-executed MAPR (approvalId reference only; record fetched from Passport server-to-server; server-derived env; dryRun:true returns structuredAssignmentsDigest; single consumption; does not flip LEGACY_BROAD; IdP tables untouched)' })
  seatAssignmentApply(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>, @Headers('authorization') authorization?: string) {
    return this.seatApply.apply(u, body ?? {}, { authorization: authorization ?? null });
  }

  @Roles(...SUPER_ADMIN_ROLES) @Get('control-center/seat-assignments') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-013: list ACTIVE marketplace durable seat assignments for one passportSub (audited)' })
  seatAssignments(@CurrentUser() u: AuthUser, @Query('passportSub') passportSub: string) { return this.seatApply.listForSub(u, passportSub); }

  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin') @Get('control-center/approvals-inbox') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Control Center: unified pending-approvals inbox — queue counts + actionable rows bound to domain decide APIs (no second SoR; audited)' })
  approvalsInbox(@CurrentUser() u: AuthUser) { return this.svc.approvalsInbox(u); }

  @Roles(...HR) @StepUp() @Post('staff') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Onboard an internal user with least-privilege roles of the brand (HR never grants super admin; only a super admin grants an HR role; fresh MFA step-up)' })
  onboard(@CurrentUser() u: AuthUser, @Body() body: Record<string, any>) { return this.svc.onboard(u, body); }

  @Roles(...HR) @StepUp() @Post('staff/:id/offboard') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Offboard an internal user (reason required, fresh MFA step-up)' })
  offboard(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { reason?: string }) { return this.svc.offboard(u, id, body); }

  @Roles(...SUPER_ADMIN_ROLES) @StepUp() @Post('staff/:id/reassign') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Reassign a seat (same workEmail) to a new person; Passport role transfer remains separate; fresh MFA step-up' })
  reassign(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { displayName?: string; passportSub?: string; reason?: string }) {
    return this.svc.reassignSeat(u, id, body);
  }

  @Roles(...HR) @Get('access-reviews') @ApiOkResponse(ARR) @ApiOperation({ summary: 'Access reviews of one brand' })
  reviews(@CurrentUser() u: AuthUser, @Query('brand') brand: string) { return this.svc.listReviews(u, brand); }

  @Roles(...HR) @StepUp() @Post('access-reviews') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Attest an access review (snapshot of role holders and findings; fresh MFA step-up)' })
  attest(@CurrentUser() u: AuthUser, @Body() body: Record<string, any>) { return this.svc.attestReview(u, body); }

  @Roles(...SUPER_ADMIN_ROLES) @StepUp() @Post('legal/seal-verify') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Legal: verify the audit-log seal chain (fresh MFA step-up; audited)' })
  sealVerify(@CurrentUser() u: AuthUser) { return this.svc.sealVerify(u); }

  @Roles(...SUPER_ADMIN_ROLES, 'support') @Get('support/lookup') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Support: masked status card for a booking, order, payment, join-request or partner reference; never a patient identifier; audited' })
  lookup(@CurrentUser() u: AuthUser, @Query('ref') ref: string) { return this.svc.lookup(u, ref); }

  @Roles(...PATIENT_ACCOUNT_ADMIN) @Get('control-center/patient-accounts/lookup') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Wave 2 C: Marketplace-scoped masked patient-account admin lookup (status, contact verification, restrictions, recovery flags, booking/order refs, support cases); never clinical 360 or raw PHI; Business seats denied; audited' })
  patientAccountLookup(@CurrentUser() u: AuthUser, @Query('ref') ref: string) { return this.patientAdmin.lookup(u, ref); }
  @Roles(...ANY_INTERNAL) @Get('control-center/admin-search') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Control Center: permission-aware admin search (reference, partners, leads, tickets, staff); categories gated by role; never patient identifiers; audited' })
  adminSearch(@CurrentUser() u: AuthUser, @Query('q') q: string, @Query('category') category?: string) {
    return this.svc.adminSearch(u, q, category);
  }

  @Roles(...SUPPORT) @Get('control-center/support-tickets') @ApiOkResponse(ARR) @ApiOperation({ summary: 'P1: list masked support tickets inside caller product + country scope (no PHI; filters only narrow)' })
  listTickets(
    @CurrentUser() u: AuthUser,
    @Query('status') status?: string,
    @Query('productScope') productScope?: string,
  ) {
    return this.p12.listTickets(u, status, productScope);
  }

  @Roles(...SUPPORT) @Get('control-center/support-tickets/:id') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'P1: one masked support ticket; one assignment tuple must cover its product + country + org + tenant (out-of-scope → 404)' })
  getTicket(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.p12.getTicket(u, id); }

  @Roles(...SUPPORT) @Post('control-center/support-tickets') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'P1: create a masked support ticket with explicit productScope + market (scoped)' })
  createTicket(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) { return this.p12.createTicket(u, body); }

  @Roles(...SUPPORT) @Patch('control-center/support-tickets/:id') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'P1: update support ticket status / note (out-of-scope → 404)' })
  patchTicket(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) { return this.p12.patchTicket(u, id, body); }

  @Roles(...ANY_INTERNAL) @Get('control-center/jit') @ApiOkResponse(ARR) @ApiOperation({ summary: 'PAM: JIT requests and grants (platform owner sees all; others see their own); open rows past their window are swept to EXPIRED' })
  listJit(@CurrentUser() u: AuthUser, @Query('status') status?: string) { return this.jit.list(u, status); }

  @Roles(...ANY_INTERNAL) @StepUp() @Post('control-center/jit') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'PAM (legacy path): files a JIT REQUEST (PENDING_APPROVAL); it no longer grants directly. Same body as /jit/requests' })
  grantJit(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) { return this.jit.request(u, body); }

  @Roles(...ANY_INTERNAL) @StepUp() @Post('control-center/jit/requests') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'PAM: request a scoped, time-boxed elevation for yourself (platform owner: for a verified workforce member). Grants nothing until approved and activated; fresh MFA step-up' })
  requestJit(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) { return this.jit.request(u, body); }

  @Roles(...SUPER_ADMIN_ROLES) @StepUp() @Post('control-center/jit/:id/approve') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'PAM: approve a pending request (platform owner; never the requester or the grantee; fresh MFA)' })
  approveJit(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) { return this.jit.approve(u, id, body); }

  @Roles(...SUPER_ADMIN_ROLES) @StepUp() @Post('control-center/jit/:id/reject') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'PAM: reject a pending request with a note (platform owner; fresh MFA)' })
  rejectJit(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) { return this.jit.reject(u, id, body); }

  @Roles(...ANY_INTERNAL) @Post('control-center/jit/:id/cancel') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'PAM: requester or grantee withdraws a pending or approved request' })
  cancelJit(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.jit.cancel(u, id); }

  @Roles(...ANY_INTERNAL) @StepUp() @Post('control-center/jit/:id/activate') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'PAM: grantee activates an approved elevation; the TTL starts now (fresh MFA)' })
  activateJit(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.jit.activate(u, id); }

  @Roles(...ANY_INTERNAL) @StepUp() @Post('control-center/jit/:id/revoke') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'PAM: revoke an open request or grant (platform owner, or the grantee giving it up; fresh MFA)' })
  revokeJit(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { reason?: string }) { return this.jit.revoke(u, id, body); }

  @Roles(...SUPER_ADMIN_ROLES, 'finance', 'ops_admin') @Post('control-center/commercial-simulate') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Wave 2: dry-run SaaS + marketplace commercial simulation (SIMULATED only; no writes)' })
  commercialSimulate(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) { return this.p12.commercialSimulate(u, body); }

  @Roles(...SUPER_ADMIN_ROLES, 'finance') @StepUp() @Post('control-center/commercial/apply') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'R-13: gated stub for future live CC commercial writers — asserts FINANCIAL_MUTATIONS kill switch; never writes ledger / Gate D; fresh MFA step-up',
  })
  commercialApplyStub(@CurrentUser() u: AuthUser) {
    return this.p12.commercialApplyStub(u);
  }

  @Roles(...ANY_INTERNAL) @Get('control-center/markets') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'P2 shell: allowed markets for this principal (EG pilot default)' })
  markets(@CurrentUser() u: AuthUser) { return this.p12.marketsOf(u); }

  // ── Scenario H / MP-P0-07: explicit clinical Data Plane denial (always 403; audited; no chart content) ──
  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin', 'support') @Get('control-center/clinical/encounters/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Scenario H: clinical encounter read via Control Center is always denied (403 FORBIDDEN_CLINICAL_DATA); Control Plane ≠ Data Plane' })
  denyEncounter(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('purpose') purpose?: string) {
    return this.clinicalDeny.denyRead(u, 'encounter', id, purpose);
  }

  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin', 'support') @Get('control-center/clinical/prescriptions/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Scenario H: prescription content via Control Center is always denied (403 FORBIDDEN_CLINICAL_DATA)' })
  denyPrescription(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('purpose') purpose?: string) {
    return this.clinicalDeny.denyRead(u, 'prescription', id, purpose);
  }

  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin', 'support') @Get('control-center/clinical/lab-results/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Scenario H: lab result content via Control Center is always denied (403 FORBIDDEN_CLINICAL_DATA)' })
  denyLabResult(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('purpose') purpose?: string) {
    return this.clinicalDeny.denyRead(u, 'lab_result', id, purpose);
  }

  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin', 'support') @Get('control-center/clinical/radiology-reports/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Scenario H: radiology report content via Control Center is always denied (403 FORBIDDEN_CLINICAL_DATA)' })
  denyRadiology(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('purpose') purpose?: string) {
    return this.clinicalDeny.denyRead(u, 'radiology_report', id, purpose);
  }

  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin', 'support') @Get('control-center/clinical/attachments/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Scenario H: clinical attachment via Control Center is always denied (403 FORBIDDEN_CLINICAL_DATA)' })
  denyAttachment(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('purpose') purpose?: string) {
    return this.clinicalDeny.denyRead(u, 'clinical_attachment', id, purpose);
  }

  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin', 'legal', 'finance', 'support') @Get('control-center/audit-events') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Control Center Audit Center: scoped search over existing AuditLog (auth.denied.*, internal.*, audit.*); redacted metadata; no PHI; audited as internal.audit_center_searched' })
  auditEvents(
    @CurrentUser() u: AuthUser,
    @Query('action') action?: string,
    @Query('actor') actor?: string,
    @Query('from') from?: string,
    @Query('to') to?: string,
    @Query('take') take?: string,
  ) {
    return this.p12.searchAuditEvents(u, { action, actor, from, to, take: take ? Number(take) : undefined });
  }
}
