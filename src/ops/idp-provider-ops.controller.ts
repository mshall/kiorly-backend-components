import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Request } from 'express';
import { AuthUser, CurrentUser, Roles, StepUp } from '../common/auth';
import { IDP_PROVIDER_OPS_ROLES } from './idp-provider-permissions';
import { IdpProviderOpsService } from './idp-provider-ops.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };

function operatorBearer(req: Request): string {
  const h = String(req.headers.authorization ?? '');
  if (!h.toLowerCase().startsWith('bearer ')) return '';
  return h.slice(7).trim();
}

/**
 * IDP-05 / FINAL-GAP-09 Identity Provider + Migration Management Center (Global Workspace).
 * Roles: platform_owner / super_admin / identity_provider_steward only.
 * Passport `/api/v1/idp/*` is SoR for config/job state — no process-local lifecycle Maps.
 * OFF unless CONTROL_CENTER_IDENTITY_PROVIDERS_ENABLED=true. Mutations need @StepUp + admin-writes kill switch.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/identity-providers')
export class IdpProviderOpsController {
  constructor(private readonly svc: IdpProviderOpsService) {}

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get() @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'IDP-05: Identity Providers hub — Passport summary, lifecycle, capabilities (no secrets)' })
  hub(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.hub(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('summary') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'IDP-05: operating mode + multi-provider summary (Passport SoR)' })
  summary(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.summary(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('provider-management') @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'FINAL-GAP-09: provider management — active provider/scope, mode, versions, issuer/client refs, capabilities, MFA, readiness, approvals, previous config, recovery',
  })
  providerManagement(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.providerManagement(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('capabilities') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'IDP-05: capability highlights + Passport steward capabilities' })
  capabilities(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.capabilities(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('lifecycle') @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'IDP-07: provider configuration lifecycle from Passport configs' })
  lifecycle(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.lifecycle(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('configs') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'IDP-05: Passport provider config revisions (secret refs only)' })
  configs(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.configs(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('health') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'IDP-05: Passport IdP control-plane health' })
  health(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.health(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('recovery') @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'FINAL-GAP-07 / IDP-10 / IDP-L: Passport administrative recovery config (lockout prevention; no secrets; Cognito default / cutover OFF)',
  })
  recovery(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.recovery(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('modes') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'IDP-04: Passport operating mode for this deployment scope' })
  modes(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.modes(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('approvals') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'IDP-05: recent Passport IdP change approvals' })
  approvals(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.approvals(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('audit') @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'IDP-05: recent identity-providers audit events from Passport' })
  audit(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.auditLog(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('migration/readiness') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: migration readiness + exact risks (Passport SoR)' })
  migrationReadiness(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.migrationReadiness(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('migration/jobs') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: list Passport synthetic migration jobs' })
  listMigrationJobs(@CurrentUser() u: AuthUser, @Req() req: Request) {
    return this.svc.listMigrationJobs(u, operatorBearer(req));
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('migration/jobs/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: Passport migration job detail (no secrets)' })
  getMigrationJob(@CurrentUser() u: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.svc.getMigrationJob(u, operatorBearer(req), id);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('migration/jobs/:id/history') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: Passport migration job audit history' })
  migrationHistory(@CurrentUser() u: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.svc.migrationHistory(u, operatorBearer(req), id);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @Get('migration/jobs/:id/evidence') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: authorized migration evidence export (no passwords/OTP/keys/tokens)' })
  migrationEvidence(@CurrentUser() u: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.svc.migrationEvidence(u, operatorBearer(req), id);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('lifecycle/transition') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'IDP-07: governed lifecycle transition (Passport SoR; fresh MFA step-up; maker-checker; admin-writes kill switch)',
  })
  transition(@CurrentUser() u: AuthUser, @Req() req: Request, @Body() body: Record<string, unknown>) {
    return this.svc.transition(u, operatorBearer(req), body as { id?: string; to?: string; note?: string; approvalId?: string });
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('migration/cohorts/synthetic') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: create synthetic cohort in Passport (no real users)' })
  createSyntheticCohort(@CurrentUser() u: AuthUser, @Req() req: Request, @Body() body: Record<string, unknown>) {
    return this.svc.createSyntheticCohort(u, operatorBearer(req), body);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('migration/jobs') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: create Passport synthetic migration job' })
  createMigrationJob(@CurrentUser() u: AuthUser, @Req() req: Request, @Body() body: Record<string, unknown>) {
    return this.svc.createMigrationJob(u, operatorBearer(req), body);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('migration/jobs/:id/preview') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: dry-run preview with conflicts and credential limitations' })
  migrationPreview(@CurrentUser() u: AuthUser, @Req() req: Request, @Param('id') id: string) {
    return this.svc.migrationPreview(u, operatorBearer(req), id);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('migration/jobs/:id/execute') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: execute synthetic migration batch (trusted approval required)' })
  migrationExecute(
    @CurrentUser() u: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.svc.migrationExecute(u, operatorBearer(req), id, body);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('migration/jobs/:id/resume') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: resume paused Passport migration job (trusted approval)' })
  migrationResume(
    @CurrentUser() u: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.svc.migrationResume(u, operatorBearer(req), id, body);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('migration/jobs/:id/retry') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: retry failed synthetic migration items (trusted approval)' })
  migrationRetry(
    @CurrentUser() u: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.svc.migrationRetry(u, operatorBearer(req), id, body);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('migration/jobs/:id/reconcile') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: reconcile conflicts after MFA re-enrollment' })
  migrationReconcile(
    @CurrentUser() u: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.svc.migrationReconcile(u, operatorBearer(req), id, body);
  }

  @Roles(...IDP_PROVIDER_OPS_ROLES) @StepUp() @Post('migration/jobs/:id/rollback') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'FINAL-GAP-09: controlled rollback of synthetic migration (trusted approval)' })
  migrationRollback(
    @CurrentUser() u: AuthUser,
    @Req() req: Request,
    @Param('id') id: string,
    @Body() body: Record<string, unknown>,
  ) {
    return this.svc.migrationRollback(u, operatorBearer(req), id, body);
  }
}
