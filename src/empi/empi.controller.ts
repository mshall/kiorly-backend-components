import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { applyDecorators } from '@nestjs/common';
import { ApiCreatedResponse, ApiOkResponse, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { AssuranceEvidenceKind } from '@kiorly/patient-identity';
import { AuthUser, CurrentUser, OpsOnly, StepUp, SuperAdminOnly } from '../common/auth';
import { badRequest } from '../common/errors';
import * as dto from './empi.dto';
import { EmpiResolutionService } from './empi-resolution.service';
import { EmpiService } from './empi.service';

const WHY: Record<number, string> = {
  400: 'Missing or malformed input', 401: 'No or invalid token, or STEP_UP_REQUIRED', 403: 'Role not allowed, unregistered source or maker-checker rule',
  404: 'Identity, mapping, evidence or proposal not found', 409: 'State conflict (already mapped, revoked, decided or inactive)', 422: 'Identity invariant not satisfied (e.g. LINK_NOT_AUTHORIZED)',
};
const Errors = (...codes: number[]) => applyDecorators(...[401, 403, ...codes].map((status) => ApiResponse({ status, description: WHY[status], type: dto.EmpiErrorDto })));

const text = (v: unknown, field: string): string => {
  if (typeof v !== 'string' || !v.trim() || v.length > 200) throw badRequest('INVALID_INPUT', `${field} is required`);
  return v.trim();
};

const list = (v: unknown, field: string): string[] => {
  if (!Array.isArray(v) || !v.length || v.length > 20) throw badRequest('INVALID_INPUT', `${field} must be a non-empty list`);
  return v.map((x) => text(x, field));
};

/**
 * Identity Resolution Center and EMPI operations. Platform operators only; no search by name, phone or demographics, so there is no
 * cross-provider directory. Evidence verifier, timestamps and assurance level are never read from the request body.
 */
@ApiTags('empi')
@Controller('admin/empi')
@OpsOnly()
export class EmpiController {
  constructor(private readonly empi: EmpiService, private readonly resolution: EmpiResolutionService) {}

  @Post('masters')
  @ApiCreatedResponse({ type: dto.EmpiMasterDto }) @Errors()
  create(@CurrentUser() u: AuthUser) { return this.empi.createMaster(u.sub); }

  @Get('masters/:kupid/assurance')
  @ApiOkResponse({ type: dto.EmpiAssessmentDto }) @Errors(404)
  assurance(@Param('kupid') kupid: string) { return this.empi.assess(kupid); }

  @Get('sources')
  @ApiOkResponse({ type: dto.EmpiSourceDto, isArray: true }) @Errors()
  sources() { return this.empi.listSources(); }

  @Post('sources') @StepUp()
  @ApiCreatedResponse({ type: dto.EmpiSourceStatusDto }) @Errors(400, 409)
  registerSource(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>) {
    return this.empi.registerSource(u.sub, {
      sourceRef: text(b.sourceRef, 'sourceRef'), ownerRef: text(b.ownerRef, 'ownerRef'), allowedKinds: list(b.allowedKinds, 'allowedKinds'),
      allowedMethods: list(b.allowedMethods, 'allowedMethods'), holderBindingAllowed: b.holderBindingAllowed === true,
    });
  }

  @Post('sources/:sourceRef/approve') @HttpCode(200) @StepUp() @SuperAdminOnly()
  @ApiOkResponse({ type: dto.EmpiSourceStatusDto }) @Errors(404, 409)
  approveSource(@CurrentUser() u: AuthUser, @Param('sourceRef') ref: string) { return this.empi.approveSource(u.sub, ref); }

  @Post('sources/:sourceRef/disable') @HttpCode(200) @StepUp() @SuperAdminOnly()
  @ApiOkResponse({ type: dto.EmpiSourceDisabledDto }) @Errors(400, 404)
  disableSource(@CurrentUser() u: AuthUser, @Param('sourceRef') ref: string, @Body() b: Record<string, unknown>) { return this.empi.disableSource(u.sub, ref, text(b.reason, 'reason')); }

  @Post('masters/:kupid/evidence') @StepUp()
  @ApiCreatedResponse({ type: dto.EmpiEvidenceRecordedDto }) @Errors(400, 404, 409)
  evidence(@CurrentUser() u: AuthUser, @Param('kupid') kupid: string, @Body() b: Record<string, unknown>) {
    return this.empi.recordEvidence(u.sub, kupid, {
      sourceRef: text(b.sourceRef, 'sourceRef'), kind: text(b.kind, 'kind') as AssuranceEvidenceKind, method: text(b.method, 'method'),
      evidenceRef: b.evidenceRef === undefined ? undefined : text(b.evidenceRef, 'evidenceRef'),
      holderBound: b.holderBound === true, validDays: typeof b.validDays === 'number' ? b.validDays : undefined,
    });
  }

  @Post('evidence/:evidenceId/revoke') @HttpCode(200) @StepUp()
  @ApiOkResponse({ type: dto.EmpiEvidenceRevokedDto }) @Errors(400, 404, 409)
  revoke(@CurrentUser() u: AuthUser, @Param('evidenceId') id: string, @Body() b: Record<string, unknown>) { return this.empi.revokeEvidence(u.sub, id, text(b.reason, 'reason')); }

  @Post('masters/:kupid/documents') @StepUp()
  @ApiCreatedResponse({ type: dto.EmpiDocumentBoundDto }) @Errors(400, 404, 409, 422)
  document(@CurrentUser() u: AuthUser, @Param('kupid') kupid: string, @Body() b: Record<string, unknown>) {
    return this.empi.bindDocument(u.sub, kupid, { namespace: text(b.namespace, 'namespace'), documentType: text(b.documentType, 'documentType'), valueBlindIndex: text(b.valueBlindIndex, 'valueBlindIndex') });
  }

  @Post('mappings') @StepUp()
  @ApiCreatedResponse({ type: dto.EmpiMappingDto }) @Errors(400, 404, 409, 422)
  link(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>) {
    return this.empi.linkLocal(u.sub, { kupid: text(b.kupid, 'kupid'), orgRef: text(b.orgRef, 'orgRef'), localPatientRef: text(b.localPatientRef, 'localPatientRef') });
  }

  @Post('mappings/:mappingId/revoke') @HttpCode(200) @StepUp()
  @ApiOkResponse({ type: dto.EmpiMappingRevokedDto }) @Errors(400, 404, 409, 422)
  unlink(@CurrentUser() u: AuthUser, @Param('mappingId') id: string, @Body() b: Record<string, unknown>) { return this.empi.unlink(u.sub, id, text(b.reason, 'reason')); }

  @Post('mappings/resolve') @HttpCode(200)
  @ApiOkResponse({ type: dto.EmpiResolvedDto }) @Errors(400, 404, 409, 422)
  resolve(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>) { return this.empi.resolve(u.sub, text(b.orgRef, 'orgRef'), text(b.localPatientRef, 'localPatientRef')); }

  // ---- Identity Resolution Center: review queue, disputes and historical-link migration ----

  @Get('queue')
  @ApiOkResponse({ schema: { type: 'object', additionalProperties: true } }) @Errors()
  queue() { return this.resolution.queue(); }

  @Post('mappings/:mappingId/suspend') @HttpCode(200) @StepUp()
  @ApiOkResponse({ schema: { type: 'object', additionalProperties: true } }) @Errors(400, 404, 409)
  suspendMapping(@CurrentUser() u: AuthUser, @Param('mappingId') id: string, @Body() b: Record<string, unknown>) { return this.resolution.suspendMapping(u.sub, id, text(b.reason, 'reason')); }

  @Post('mappings/:mappingId/reinstate') @HttpCode(200) @StepUp() @SuperAdminOnly()
  @ApiOkResponse({ schema: { type: 'object', additionalProperties: true } }) @Errors(400, 404, 409)
  reinstateMapping(@CurrentUser() u: AuthUser, @Param('mappingId') id: string, @Body() b: Record<string, unknown>) { return this.resolution.reinstateMapping(u.sub, id, text(b.reason, 'reason')); }

  @Post('masters/:kupid/suspend') @HttpCode(200) @StepUp()
  @ApiOkResponse({ schema: { type: 'object', additionalProperties: true } }) @Errors(400, 404, 409)
  suspendMaster(@CurrentUser() u: AuthUser, @Param('kupid') id: string, @Body() b: Record<string, unknown>) { return this.resolution.suspendMaster(u.sub, id, text(b.reason, 'reason')); }

  @Post('masters/:kupid/reinstate') @HttpCode(200) @StepUp() @SuperAdminOnly()
  @ApiOkResponse({ schema: { type: 'object', additionalProperties: true } }) @Errors(400, 404, 409)
  reinstateMaster(@CurrentUser() u: AuthUser, @Param('kupid') id: string, @Body() b: Record<string, unknown>) { return this.resolution.reinstateMaster(u.sub, id, text(b.reason, 'reason')); }

  @Post('migration/dry-run') @HttpCode(200)
  @ApiOkResponse({ schema: { type: 'object', additionalProperties: true } }) @Errors()
  dryRun() { return this.resolution.dryRun(); }

  @Post('migration/apply') @HttpCode(200) @StepUp() @SuperAdminOnly()
  @ApiOkResponse({ schema: { type: 'object', additionalProperties: true } }) @Errors(400)
  apply(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>) { return this.resolution.apply(u.sub, text(b.reason, 'reason')); }

  @Post('migration/:runId/rollback') @HttpCode(200) @StepUp() @SuperAdminOnly()
  @ApiOkResponse({ schema: { type: 'object', additionalProperties: true } }) @Errors(400, 404)
  rollback(@CurrentUser() u: AuthUser, @Param('runId') runId: string, @Body() b: Record<string, unknown>) { return this.resolution.rollback(u.sub, runId, text(b.reason, 'reason')); }

  @Get('proposals')
  @ApiOkResponse({ type: dto.EmpiProposalDto, isArray: true }) @Errors()
  proposals(@Query('status') status?: string): any { return this.empi.listProposals(status); }

  @Post('proposals') @StepUp()
  @ApiCreatedResponse({ type: dto.EmpiProposalCreatedDto }) @Errors(400, 404, 409, 422)
  propose(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>) {
    const kind = b.kind === 'UNMERGE' ? 'UNMERGE' : b.kind === 'MERGE' ? 'MERGE' : null;
    if (!kind) throw badRequest('INVALID_INPUT', 'kind must be MERGE or UNMERGE');
    return this.empi.propose(u.sub, {
      kind, reason: text(b.reason, 'reason'),
      ...(kind === 'MERGE' ? { sourceKupid: text(b.sourceKupid, 'sourceKupid'), survivorKupid: text(b.survivorKupid, 'survivorKupid') } : { mergeId: text(b.mergeId, 'mergeId') }),
    });
  }

  @Post('proposals/:proposalId/approve') @HttpCode(200) @StepUp() @SuperAdminOnly()
  @ApiOkResponse({ type: dto.EmpiDecisionDto }) @Errors(404, 409, 422)
  approve(@CurrentUser() u: AuthUser, @Param('proposalId') id: string) { return this.empi.decide(u.sub, id, 'APPROVE'); }

  @Post('proposals/:proposalId/reject') @HttpCode(200) @StepUp()
  @ApiOkResponse({ type: dto.EmpiDecisionDto }) @Errors(404, 409)
  reject(@CurrentUser() u: AuthUser, @Param('proposalId') id: string) { return this.empi.decide(u.sub, id, 'REJECT'); }
}
