import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, OPS_ROLES, Roles, StepUp, SUPER_ADMIN_ROLES } from '../common/auth';
import { GovernedActionService } from './governed-action.service';
import { EnterpriseOpsService } from './enterprise-ops.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };

const OPS = [...OPS_ROLES, 'support', 'identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward', 'growth_admin', 'marketing', 'legal', 'hr', 'kiorly_admin', 'kiorly_ops', 'kiorly_hr', 'kiorly_legal'] as const;
const ELEVATION = [...SUPER_ADMIN_ROLES, 'hr', 'kiorly_hr'] as const;

@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/enterprise-ops')
export class EnterpriseOpsController {
  constructor(
    private readonly governed: GovernedActionService,
    private readonly ops: EnterpriseOpsService,
  ) {}

  @Roles(...OPS)
  @Get('governed-actions/catalogue')
  @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'ENT-08: governed action catalogue (maker-checker for enterprise ops mutations)' })
  governedCatalogue() {
    return this.governed.catalogue();
  }

  @Roles(...OPS)
  @Get('governed-actions')
  @ApiOkResponse(ARR)
  governedList(@CurrentUser() u: AuthUser, @Query('status') status?: string) {
    return this.governed.list(u, status);
  }

  @Roles(...OPS)
  @Get('governed-actions/:id')
  @ApiOkResponse(OBJ)
  governedGet(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.governed.get(u, id);
  }

  @Roles(...OPS)
  @StepUp()
  @Post('governed-actions')
  @ApiOkResponse(OBJ)
  governedRequest(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.governed.request(u, body);
  }

  @Roles(...OPS)
  @StepUp()
  @Post('governed-actions/:id/approve')
  @ApiOkResponse(OBJ)
  governedApprove(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.governed.approve(u, id, body?.note ? String(body.note) : undefined);
  }

  @Roles(...OPS)
  @Post('governed-actions/:id/reject')
  @ApiOkResponse(OBJ)
  governedReject(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.governed.reject(u, id, body?.note ? String(body.note) : undefined);
  }

  @Roles(...OPS)
  @Post('governed-actions/:id/withdraw')
  @ApiOkResponse(OBJ)
  governedWithdraw(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.governed.withdraw(u, id);
  }

  @Roles(...OPS)
  @StepUp()
  @Post('governed-actions/:id/retry')
  @ApiOkResponse(OBJ)
  governedRetry(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.governed.retry(u, id);
  }

  @Roles(...OPS)
  @Get('registry/overview')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'CLOSE-028 OPS-04 registry lifecycle overview (flag-gated)' })
  registryOverview(@CurrentUser() u: AuthUser) {
    return this.ops.registryOverview(u);
  }

  @Roles(...OPS)
  @Get('registry/records')
  @ApiOkResponse(OBJ)
  registryRecords(@CurrentUser() u: AuthUser, @Query('type') type: string, @Query('status') status?: string) {
    return this.ops.registryRecords(u, type, status);
  }

  @Roles('support', 'ops_admin', ...SUPER_ADMIN_ROLES, 'marketplace_super_admin')
  @Get('patient-accounts/lookup')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'CLOSE-029 OPS-05 masked patient account lookup (no clinical 360)' })
  patientLookup(@CurrentUser() u: AuthUser, @Query('ref') ref: string) {
    return this.ops.patientLookup(u, ref);
  }

  @Roles(...OPS)
  @Get('support/queues')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'CLOSE-030 OPS-06 domain queue board with SLA summary' })
  supportQueues(@CurrentUser() u: AuthUser) {
    return this.ops.supportQueues(u);
  }

  @Roles(...OPS)
  @Get('unified')
  @ApiOkResponse(OBJ)
  unifiedOps(@CurrentUser() u: AuthUser) {
    return this.ops.unifiedOps(u);
  }

  @Roles(...OPS)
  @StepUp()
  @Post('support/tickets/:id/route')
  @ApiOkResponse(OBJ)
  routeTicket(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.ops.routeTicket(u, id, body);
  }

  @Roles(...OPS)
  @StepUp()
  @Post('support/tickets/:id/escalate')
  @ApiOkResponse(OBJ)
  escalateTicket(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.ops.escalateTicket(u, id, body);
  }

  @Roles(...OPS)
  @Post('support/tickets/:id/first-response')
  @ApiOkResponse(OBJ)
  firstResponse(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.ops.stampFirstResponse(u, id);
  }

  @Roles(...OPS)
  @Get('trust-safety/cases')
  @ApiOkResponse(ARR)
  trustSafetyList(@CurrentUser() u: AuthUser, @Query('status') status?: string) {
    return this.ops.trustSafetyList(u, status);
  }

  @Roles(...OPS)
  @StepUp()
  @Post('trust-safety/cases')
  @ApiOkResponse(OBJ)
  trustSafetyCreate(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.ops.trustSafetyCreate(u, body);
  }

  @Roles(...OPS, 'growth_admin', 'marketing', 'kiorly_marketing')
  @Get('marketing/overview')
  @ApiOkResponse(OBJ)
  marketingOverview(@CurrentUser() u: AuthUser) {
    return this.ops.marketingOverview(u);
  }

  @Roles(...OPS, 'legal', 'kiorly_legal')
  @Get('compliance/overview')
  @ApiOkResponse(OBJ)
  complianceOverview(@CurrentUser() u: AuthUser) {
    return this.ops.complianceOverview(u);
  }

  @Roles(...OPS, 'legal', 'kiorly_legal')
  @StepUp()
  @Post('compliance/items')
  @ApiOkResponse(OBJ)
  complianceCreate(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.ops.complianceCreate(u, body);
  }

  @Roles(...OPS, 'legal', 'kiorly_legal')
  @StepUp()
  @Post('compliance/sync-signals')
  @ApiOkResponse(OBJ)
  complianceSync(@CurrentUser() u: AuthUser) {
    return this.ops.complianceSyncSignals(u);
  }

  @Roles(...OPS)
  @Get('platform-health')
  @ApiOkResponse(OBJ)
  platformHealth(@CurrentUser() u: AuthUser) {
    return this.ops.platformHealth(u);
  }

  @Roles(...OPS)
  @Get('incidents')
  @ApiOkResponse(ARR)
  incidents(@CurrentUser() u: AuthUser) {
    return this.ops.listIncidents(u);
  }

  @Roles(...OPS)
  @StepUp()
  @Post('incidents')
  @ApiOkResponse(OBJ)
  createIncident(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.ops.createIncident(u, body);
  }

  @Roles(...OPS)
  @Post('incidents/:id/notes')
  @ApiOkResponse(OBJ)
  incidentNote(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.ops.incidentNote(u, id, body);
  }

  @Roles(...ELEVATION)
  @Get('access/custom-roles')
  @ApiOkResponse(ARR)
  customRoles(@CurrentUser() u: AuthUser) {
    return this.ops.listCustomRoles(u);
  }

  @Roles(...ELEVATION)
  @StepUp()
  @Post('access/custom-roles')
  @ApiOkResponse(OBJ)
  createCustomRole(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.ops.createCustomRole(u, body);
  }

  @Roles(...ELEVATION)
  @StepUp()
  @Post('access/custom-roles/:id/submit')
  @ApiOkResponse(OBJ)
  submitCustomRole(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.ops.submitCustomRole(u, id);
  }

  @Roles(...ELEVATION)
  @StepUp()
  @Post('access/delegations')
  @ApiOkResponse(OBJ)
  createDelegation(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.ops.createDelegation(u, body);
  }

  @Roles(...OPS)
  @Get('config')
  @ApiOkResponse(OBJ)
  configGovernance(@CurrentUser() u: AuthUser) {
    return this.ops.configGovernance(u);
  }

  @Roles(...OPS)
  @Get('marketplace/overview')
  @ApiOkResponse(OBJ)
  marketplaceOverview(@CurrentUser() u: AuthUser) {
    return this.ops.marketplaceAdminOverview(u);
  }

  @Roles(...OPS)
  @Get('business/overview')
  @ApiOkResponse(OBJ)
  businessOverview(@CurrentUser() u: AuthUser) {
    return this.ops.businessAdminOverview(u);
  }
}