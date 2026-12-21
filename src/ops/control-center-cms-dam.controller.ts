import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { CMS_APPROVE_ROLES, CMS_READ_ROLES, CMS_WRITE_ROLES } from './control-center-cms-publish';
import { ControlCenterCmsDamService } from './control-center-cms-dam.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

/**
 * R10-09 Digital Asset Management — under the CMS content hub (same flag).
 * Public marketing assets only. Authenticated download remains; R11-12 mints
 * version-aware public URLs only for CLEAN ACTIVE assets (see public/cms-dam).
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/cms/dam')
export class ControlCenterCmsDamController {
  constructor(private readonly svc: ControlCenterCmsDamService) {}

  @Roles(...CMS_READ_ROLES) @Get('catalogue') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'CMS DAM catalogue: products, MIME/size limits, ClamAV scan capability + GuardDuty NEEDS_HUMAN; R11-02 assignment-preserving ABAC markets' })
  catalogue(@CurrentUser() u: AuthUser) { return this.svc.catalogue(u); }

  @Roles(...CMS_READ_ROLES) @Get('assets') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Browse/search DAM assets (folder/tags/product/market/ownership); R11-02 assignment-preserving scope — omitted filters never broaden' })
  list(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) { return this.svc.list(u, q); }

  @Roles(...CMS_READ_ROLES) @Get('assets/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'DAM asset detail + version history' })
  get(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.get(u, id); }

  @Roles(...CMS_READ_ROLES) @Get('assets/:id/content') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Authenticated download of DAM bytes (base64); CLEAN only' })
  download(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.download(u, id); }

  @Roles(...CMS_WRITE_ROLES) @Post('assets') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Upload a new DAM asset (strict base64 + MIME signature + size; clinical refused)' })
  upload(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) { return this.svc.upload(u, body); }

  @Roles(...CMS_WRITE_ROLES) @Post('assets/:id/versions') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Upload a new version of an existing DAM asset' })
  newVersion(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.svc.uploadNewVersion(u, id, body);
  }

  @Roles(...CMS_WRITE_ROLES) @Patch('assets/:id') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Patch DAM metadata: folder, tags, alt text, title' })
  patch(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.svc.patchMeta(u, id, body);
  }

  @Roles(...CMS_WRITE_ROLES) @Post('assets/:id/archive') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Archive a DAM asset (soft retire)' })
  archive(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.archive(u, id); }

  @Roles(...CMS_WRITE_ROLES) @Post('assets/:id/restore') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Restore an archived DAM asset to ACTIVE' })
  restore(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.restoreArchive(u, id); }

  @Roles(...CMS_APPROVE_ROLES) @Delete('assets/:id') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Safe delete: blocked when referenced by CMS page-builder blocks or staging' })
  remove(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.remove(u, id); }
}
