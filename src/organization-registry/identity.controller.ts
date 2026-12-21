import { Body, Controller, Get, Inject, Param, Post, Query } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, StepUp, type AuthUser } from '../common/auth';
import { badRequest } from '../common/errors';
import { PROVIDER_REGISTRY, type ProviderRegistryPort } from '../common/ports/provider-registry.port';
import { assertDomain, IDENTITY_ROLES } from './identity-access';
import { IdentityGovernanceService } from './identity-governance.service';
import { IdentityMigrationService } from './identity-migration.service';
import { IdentityQueuesService } from './identity-queues.service';
import * as D from './identity.dto';
import { ENTITY_TYPES, type EntityType } from './identity.types';
import { OrganizationRegistryService } from './organization-registry.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const LIST = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } } as const;
const entityType = (v: string): EntityType => {
  if (!(ENTITY_TYPES as readonly string[]).includes(v)) throw badRequest('UNKNOWN_ENTITY_TYPE', 'Unknown identity type');
  return v as EntityType;
};

/** Identity Governance Center API. Every route needs a steward role, and each service call checks the domain of the record it touches. */
@ApiTags('identity')
@Controller('identity')
@Roles(...IDENTITY_ROLES)
export class IdentityController {
  constructor(
    private readonly registry: OrganizationRegistryService,
    private readonly governance: IdentityGovernanceService,
    private readonly migration: IdentityMigrationService,
    @Inject(PROVIDER_REGISTRY) private readonly providers: ProviderRegistryPort,
    private readonly queue: IdentityQueuesService,
  ) {}

  @Post('practitioners') @ApiCreatedResponse(OBJ) practitioner(@CurrentUser() u: AuthUser, @Body() b: D.IdentityCreatePractitionerDto) { assertDomain(u, 'PRACTITIONER'); return this.providers.registerPractitioner(u, b); }
  @Post('facilities') @ApiCreatedResponse(OBJ) facility(@CurrentUser() u: AuthUser, @Body() b: D.IdentityCreateFacilityDto) { assertDomain(u, 'FACILITY'); return this.providers.registerFacility(u, b); }
  @Post('organizations') @ApiCreatedResponse(OBJ) organization(@CurrentUser() u: AuthUser, @Body() b: D.IdentityCreateOrganizationDto) { return this.registry.createOrganization(u, b); }
  @Post('branches') @ApiCreatedResponse(OBJ) branch(@CurrentUser() u: AuthUser, @Body() b: D.IdentityCreateBranchDto) { return this.registry.createBranch(u, b); }
  @Post('workforce') @ApiCreatedResponse(OBJ) workforce(@CurrentUser() u: AuthUser, @Body() b: D.IdentityCreateWorkforceDto) { return this.registry.createWorkforce(u, b); }
  @Post('facilities/:id/operator') @ApiCreatedResponse(OBJ) operator(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityOperatorDto) { return this.governance.proposeOperator(u, id, b.organizationId, b.reason, b.evidenceRefs); }

  @Post('organizations/:id/units') @ApiCreatedResponse(OBJ) unit(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityUnitDto) { return this.registry.createUnit(u, id, b); }
  @Post('units/:id/deactivate') @ApiCreatedResponse(OBJ) unitOff(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityUnitDeactivateDto) { return this.registry.deactivateUnit(u, id, b.reason); }
  @Post('disputes') @ApiCreatedResponse(OBJ) dispute(@CurrentUser() u: AuthUser, @Body() b: D.IdentityDisputeDto) { return this.governance.openDispute(u, b.entityType, b.entityId, b.reason, b.evidenceRefs); }
  @Post('disputes/:id/resolve') @ApiCreatedResponse(OBJ) @StepUp() resolveDispute(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityDisputeResolveDto) { return this.governance.resolveDispute(u, id, b.outcome, b.resolution); }

  @Get('records/:type/:id') @ApiOkResponse(OBJ) detail(@CurrentUser() u: AuthUser, @Param('type') t: string, @Param('id') id: string) { return this.registry.detail(u, entityType(t), id); }
  @Post('records/:type/:id/status') @ApiCreatedResponse(OBJ) @StepUp() status(@CurrentUser() u: AuthUser, @Param('type') t: string, @Param('id') id: string, @Body() b: D.IdentityStatusDto) { return this.registry.setStatus(u, entityType(t), id, b.status, b.reason); }

  @Post('resolve') @ApiCreatedResponse(OBJ) resolve(@CurrentUser() u: AuthUser, @Body() b: D.IdentityResolveDto) { return this.registry.resolveByIdentifier(u, b.entityType, b.market, b.authority, b.value); }
  @Post('registrations') @ApiCreatedResponse(OBJ) addRegistration(@CurrentUser() u: AuthUser, @Body() b: D.IdentityRegistrationDto) { return this.registry.addRegistration(u, b); }
  @Post('registrations/:id/revoke') @ApiCreatedResponse(OBJ) @StepUp() revokeRegistration(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityRevokeDto) { return this.registry.revokeRegistration(u, id, b.reason); }
  @Post('mappings') @ApiCreatedResponse(OBJ) map(@CurrentUser() u: AuthUser, @Body() b: D.IdentityMappingDto) { return this.registry.mapLocal(u, b); }
  @Post('mappings/:id/status') @ApiCreatedResponse(OBJ) @StepUp() mappingStatus(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityMappingStatusDto) { return this.registry.setMappingStatus(u, id, b.status, b.reason); }

  @Get('governance/queues') @ApiOkResponse(OBJ) queues(@CurrentUser() u: AuthUser) { return this.queue.queues(u); }
  @Post('governance/duplicates/scan') @ApiCreatedResponse(OBJ) scan(@CurrentUser() u: AuthUser, @Body() b: D.IdentityScanDto) { return this.governance.scan(u, b.entityType); }
  @Get('governance/duplicates') @ApiOkResponse(LIST) duplicates(@CurrentUser() u: AuthUser, @Query('entityType') t: string, @Query('status') status?: string) { return this.governance.candidates(u, entityType(String(t)), status ? String(status) : 'OPEN'); }
  @Post('governance/duplicates/:id/dismiss') @ApiCreatedResponse(OBJ) dismiss(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityDismissDto) { return this.governance.dismiss(u, id, b.note); }

  @Post('governance/proposals/merge') @ApiCreatedResponse(OBJ) merge(@CurrentUser() u: AuthUser, @Body() b: D.IdentityMergeProposalDto) { return this.governance.proposeMerge(u, b.entityType, b.sourceId, b.targetId, b.reason, b.evidenceRefs); }
  @Post('governance/proposals/unmerge') @ApiCreatedResponse(OBJ) unmerge(@CurrentUser() u: AuthUser, @Body() b: D.IdentityUnmergeProposalDto) { return this.governance.proposeUnmerge(u, b.mergeRecordId, b.reason, b.evidenceRefs); }
  @Post('governance/proposals/correction') @ApiCreatedResponse(OBJ) correction(@CurrentUser() u: AuthUser, @Body() b: D.IdentityCorrectionProposalDto) { return this.governance.proposeCorrection(u, b.entityType, b.id, b.changes, b.reason, b.evidenceRefs); }
  @Get('governance/proposals/:id') @ApiOkResponse(OBJ) proposal(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.governance.proposal(u, id); }
  @Post('governance/proposals/:id/approve') @ApiCreatedResponse(OBJ) @StepUp() approve(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityApproveDto) { return this.governance.approve(u, id, b.contentHash); }
  @Post('governance/proposals/:id/reject') @ApiCreatedResponse(OBJ) reject(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityRejectDto) { return this.governance.reject(u, id, b.note); }

  @Post('migration/dry-runs') @ApiCreatedResponse(OBJ) async dryRun(@CurrentUser() u: AuthUser, @Body() b: D.IdentityDryRunDto) {
    if (!b.platformSource === !b.records) throw badRequest('MIGRATION_SOURCE', 'Send either platformSource or records');
    const records = b.platformSource ? await this.migration.discover(u, b.platformSource) : b.records!;
    return this.migration.dryRun(u, b.platformSource ?? 'SUBMITTED', records);
  }
  @Get('migration/runs') @ApiOkResponse(LIST) runs(@CurrentUser() u: AuthUser) { return this.migration.list(u); }
  @Get('migration/runs/:id/summary') @ApiOkResponse(OBJ) summary(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.migration.dryRunReport(u, id); }
  @Get('migration/runs/:id') @ApiOkResponse(OBJ) report(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('decision') decision?: string) { return this.migration.report(u, id, decision ? String(decision) : undefined); }
  @Post('migration/runs/:id/proposals') @ApiCreatedResponse(OBJ) migrationProposal(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityMigrationProposalDto) { return this.migration.propose(u, id, b.kind, b.reason, b.evidenceRefs); }
  @Post('migration/proposals/:id/approve') @ApiCreatedResponse(OBJ) @StepUp() migrationApprove(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: D.IdentityApproveDto) { return this.migration.approve(u, id, b.contentHash); }
}
