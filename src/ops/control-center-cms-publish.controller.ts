import { Body, Controller, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { CMS_APPROVE_ROLES, CMS_READ_ROLES, CMS_WRITE_ROLES } from './control-center-cms-publish';
import { ControlCenterCmsPublishService } from './control-center-cms-publish.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

/**
 * ENT-02 Enterprise CMS publishing depth — extends the existing Control Center content hub (no second CMS).
 * OFF unless CONTROL_CENTER_CMS_PUBLISH_ENABLED=true. Publish writes CmsPublishStaging for the SEO/static pipeline.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/cms')
export class ControlCenterCmsPublishController {
  constructor(private readonly svc: ControlCenterCmsPublishService) {}

  @Roles(...CMS_READ_ROLES) @Get('catalogue') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'CMS publish catalogue: content types, constrained templates, workflow pipeline, hub links to existing SEO/landing/plans (flag-gated; not a second CMS)' })
  catalogue(@CurrentUser() u: AuthUser) { return this.svc.catalogue(u); }

  @Roles(...CMS_READ_ROLES) @Get('ops-summary') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Content ops dashboard: real document/staging counts by status/surface/market; assignment-preserving ABAC (R10-03); no fabricated traffic' })
  opsSummary(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) { return this.svc.opsSummary(u, q); }

  @Roles(...CMS_WRITE_ROLES) @Post('media/validate') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Validate CMS media library metadata (MIME/size; clinical attachments refused as public assets)' })
  validateMedia(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) { return this.svc.validateMedia(u, body); }

  @Roles(...CMS_WRITE_ROLES) @Post('blocks/validate') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Validate constrained page-builder blocks (no arbitrary JS/unsafe HTML)' })
  validateBlocks(@CurrentUser() u: AuthUser, @Body() body: { blocks?: unknown }) { return this.svc.validateBlocks(u, body); }

  @Roles(...CMS_WRITE_ROLES) @Post('documents/:id/blocks') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R10-08: apply page-builder block ops (add/remove/reorder/duplicate/update) and save draft revision' })
  applyBlocks(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { ops?: unknown; reason?: unknown }) {
    return this.svc.applyBlocks(u, id, body);
  }

  @Roles(...CMS_APPROVE_ROLES) @Post('documents/:id/restore') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R10-08: restore a prior version into a new draft (alias of rollback; history preserved)' })
  restore(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { version?: unknown; reason?: unknown }) {
    return this.svc.restore(u, id, body);
  }

  @Roles(...CMS_READ_ROLES) @Get('documents') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'List CMS documents (type/status/surface/market filters; surface + assignment-preserving market/type ABAC; omitted filters never broaden)' })
  list(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) { return this.svc.list(u, q); }

  @Roles(...CMS_READ_ROLES) @Get('documents/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'CMS document detail with version history and publish staging rows' })
  get(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.get(u, id); }

  @Roles(...CMS_WRITE_ROLES) @Post('documents') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Create a CMS document draft (constrained template; EN+AR locales; audited)' })
  create(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) { return this.svc.create(u, body); }

  @Roles(...CMS_WRITE_ROLES) @Patch('documents/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Edit draft/rejected payload in place (preserves prior published versions)' })
  edit(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) { return this.svc.edit(u, id, body); }

  @Roles(...CMS_WRITE_ROLES) @Post('documents/:id/validate') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Validate constrained template + HTML allow-list → VALIDATED' })
  validate(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.validate(u, id); }

  @Roles(...CMS_WRITE_ROLES) @Post('documents/:id/preview') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Mint a preview token → PREVIEWED (preview-only is not complete; publish path required)' })
  preview(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.preview(u, id); }

  @Roles(...CMS_WRITE_ROLES) @Post('documents/:id/submit') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Submit for review → IN_REVIEW' })
  submit(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.submit(u, id); }

  @Roles(...CMS_APPROVE_ROLES) @Post('documents/:id/approve') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Maker-checker approve → APPROVED (different person from author)' })
  approve(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body?: { note?: unknown }) { return this.svc.approve(u, id, body); }

  @Roles(...CMS_APPROVE_ROLES) @Post('documents/:id/reject') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Maker-checker reject → REJECTED' })
  reject(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body?: { note?: unknown }) { return this.svc.reject(u, id, body); }

  @Roles(...CMS_WRITE_ROLES) @Post('documents/:id/schedule') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Schedule publish (+ optional expiration) → SCHEDULED' })
  schedule(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { publishAt?: unknown; expiresAt?: unknown }) { return this.svc.schedule(u, id, body); }

  @Roles(...CMS_APPROVE_ROLES) @Post('documents/:id/publish') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Publish → PUBLISHED and write CmsPublishStaging for the SEO/static pipeline' })
  publish(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.publish(u, id); }

  @Roles(...CMS_APPROVE_ROLES) @Post('documents/:id/verify') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Verify staging rows present → VERIFIED (Test-env render check remains manual follow-up)' })
  verify(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.verify(u, id); }

  @Roles(...CMS_WRITE_ROLES) @Post('documents/:id/withdraw') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Withdraw a non-published workflow → WITHDRAWN' })
  withdraw(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body?: { reason?: unknown }) { return this.svc.withdraw(u, id, body); }

  @Roles(...CMS_APPROVE_ROLES) @Post('documents/:id/rollback') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Rollback: new DRAFT version cloned from an older version (history preserved)' })
  rollback(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { version?: unknown; reason?: unknown }) { return this.svc.rollback(u, id, body); }

  @Roles(...CMS_READ_ROLES) @Get('documents/:id/history') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Full version history with payloads' })
  history(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.history(u, id); }

  @Roles(...CMS_READ_ROLES) @Get('documents/:id/compare') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Compare two versions (field-level diffs)' })
  compare(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: { a?: string; b?: string }) { return this.svc.compare(u, id, q); }

  @Roles(...CMS_READ_ROLES) @Get('staging') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Published staging store for the SEO/static pipeline (non-expired rows)' })
  staging(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) { return this.svc.staging(u, q); }
}
