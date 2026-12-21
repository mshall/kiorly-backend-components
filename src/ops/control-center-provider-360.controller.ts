import { Body, Controller, Delete, Get, Header, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import {
  PROV_BULK_ROLES,
  PROV_EXPORT_ROLES,
  PROV_READ_ROLES,
  PROV_REPORT_ROLES,
} from './control-center-provider-360';
import { ControlCenterProvider360Service } from './control-center-provider-360.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };

/**
 * PROV-01..15 Provider 360° Management Center (Business workspace).
 * OFF unless CONTROL_CENTER_PROVIDER_360_ENABLED=true. Reuses CS scope/facts; no clinical SoR.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/providers')
export class ControlCenterProvider360Controller {
  constructor(private readonly svc: ControlCenterProvider360Service) {}

  @Roles(...PROV_READ_ROLES)
  @Get()
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'PROV: Business Provider Registry — server-side filter/search/pagination over independent status dimensions (acquisition/onboarding/commercialReadiness/subscription/activity/marketplace/compliance); R10-01 / R11-06 subscription from billing projections (missing or incomplete snapshot ⇒ UNKNOWN, never NEVER_SUBSCRIBED); R11-08 identity and status filters paginate the registry projection in the database after classification refresh; ABAC assignment-preserving; audited',
  })
  list(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) {
    return this.svc.list(u, q);
  }

  @Roles(...PROV_READ_ROLES)
  @Get('saved-views')
  @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'PROV: list operator saved registry views (server-side filters)' })
  savedViews(@CurrentUser() u: AuthUser) {
    return this.svc.listSavedViews(u);
  }

  @Roles(...PROV_READ_ROLES)
  @Post('saved-views')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'PROV: create a saved registry view (filters applied server-side)' })
  saveView(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.svc.saveView(u, body);
  }

  @Roles(...PROV_READ_ROLES)
  @Delete('saved-views/:id')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'PROV: delete own saved registry view' })
  deleteView(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.deleteSavedView(u, id);
  }

  @Roles(...PROV_READ_ROLES)
  @Get('saved-views/:id/results')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'PROV: run a saved view through server-side list/filter/pagination' })
  savedResults(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query() q: Record<string, string>) {
    return this.svc.listFromSavedView(u, id, q);
  }

  @Roles(...PROV_REPORT_ROLES)
  @Get('analytics')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'PROV: registry analytics aggregates by status dimension (operational metadata only; no PHI; no AI)',
  })
  analytics(@CurrentUser() u: AuthUser) {
    return this.svc.analytics(u);
  }

  @Roles(...PROV_BULK_ROLES)
  @Post('bulk')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'PROV: governed bulk ops (ASSIGN_OWNER | ADD_CS_TAG | EXPORT_SELECTION via Secure Export); assignment-preserving; never auto high-risk financial changes; EXPORT never returns inline datasets',
  })
  bulk(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.svc.bulk(u, body);
  }

  @Roles(...PROV_EXPORT_ROLES)
  @Get('exports/:id/download')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'UTF-8 CSV', content: { 'text/csv': { schema: { type: 'string' } } } })
  @ApiOperation({
    summary:
      'PROV: download a Provider Registry secure export (token + fresh export permission reauth; formula-safe CSV; no clinical/contact/financial fields)',
  })
  async download(
    @CurrentUser() u: AuthUser,
    @Param('id') id: string,
    @Query('token') token: string,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.svc.downloadExport(u, id, token);
    res.setHeader('Content-Disposition', `attachment; filename="${out.filename}"`);
    res.setHeader('X-Export-Id', out.exportId);
    res.setHeader('X-Export-Expires-At', out.expiresAt);
    return out.csv;
  }

  @Roles(...PROV_READ_ROLES)
  @Get(':orgRef/migration')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'R11-20: Provider 360 migration tab — independent Migration Hub job stage, readiness and activation handoff. UNAVAILABLE stays UNKNOWN. No clinical extract.',
  })
  migration(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string) {
    return this.svc.migration(u, orgRef);
  }

  @Roles(...PROV_BULK_ROLES)
  @Post(':orgRef/migration/jobs')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'R11-20: request a synthetic Migration Hub job for an in-scope organisation. Idempotent. Hub remains the system of record. Does not import clinical files.',
  })
  createMigrationJob(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string, @Body() body: Record<string, unknown>) {
    return this.svc.createMigrationJob(u, orgRef, body ?? {});
  }

  @Roles(...PROV_READ_ROLES)
  @Get(':orgRef')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'PROV: Provider 360° profile shell — permission-gated tabs; commercial tab shows commercialReadiness + subscriptionStatus (billing SoR); lastLogin vs lastMeaningfulUsage; ACTIVITY_UNKNOWN when source missing; no clinical data; out of scope ⇒ 404',
  })
  profile(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string) {
    return this.svc.profile(u, orgRef);
  }
}
