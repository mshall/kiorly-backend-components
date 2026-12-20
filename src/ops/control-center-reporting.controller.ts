import { Body, Controller, Get, Header, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { AuthUser, CurrentUser, Roles, SUPER_ADMIN_ROLES } from '../common/auth';
import { ControlCenterReportingService } from './control-center-reporting.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };

const READ = [
  ...SUPER_ADMIN_ROLES,
  'marketplace_super_admin',
  'business_super_admin',
  'ops_admin',
  'finance',
  'support',
  'growth_admin',
  'marketing',
  'sales',
  'legal',
  'hr',
  'kiorly_admin',
  'kiorly_ops',
  'kiorly_marketing',
  'kiorly_sales',
  'kiorly_finance',
  'kiorly_legal',
  'kiorly_hr',
  'kiorly_support',
  'pricing_publisher',
  'identity_provider_steward',
  'identity_org_steward',
  'identity_workforce_steward',
] as const;

const WRITE = [
  ...SUPER_ADMIN_ROLES,
  'marketplace_super_admin',
  'business_super_admin',
  'ops_admin',
  'finance',
  'kiorly_admin',
  'kiorly_finance',
  'growth_admin',
  'legal',
] as const;

/**
 * Unified Reporting Center + Secure Export (ENT-03 / ENT-04).
 * SHARED shell; per-domain workspace + export auth in the service.
 * OFF unless CONTROL_CENTER_REPORTING_ENABLED=true.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/reporting')
export class ControlCenterReportingController {
  constructor(private readonly svc: ControlCenterReportingService) {}

  @Roles(...READ)
  @Get('catalogue')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'ENT-03 Unified Reporting Center: catalogue of authorized report domains (executive, marketplace, business, finance, subscription, CS, adoption, retention, marketing, support, compliance, ops, identity/security, audit, country, vertical). Reuses existing SoRs — no warehouse. OFF unless CONTROL_CENTER_REPORTING_ENABLED=true.',
  })
  catalogue(@CurrentUser() u: AuthUser) {
    return this.svc.catalogue(u);
  }

  @Roles(...READ)
  @Get('run')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'Run an authorized report aggregate/drill-down with filters + grouping. Auth revalidated at run time; scoped to caller markets/product; clinical forbidden; audited.',
  })
  run(@CurrentUser() u: AuthUser, @Query() q: Record<string, unknown>) {
    return this.svc.run(u, q);
  }

  @Roles(...READ)
  @Get('saved')
  @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'List the caller\'s saved report views' })
  saved(@CurrentUser() u: AuthUser) {
    return this.svc.listSaved(u);
  }

  @Roles(...WRITE)
  @Post('saved')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Save a report view (filters + authorized columns); optional authorized sharing; admin-writes kill switch' })
  saveView(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.svc.saveView(u, body);
  }

  @Roles(...READ)
  @Get('schedules')
  @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'List scheduled reports (generation status, next run)' })
  schedules(@CurrentUser() u: AuthUser) {
    return this.svc.listSchedules(u);
  }

  @Roles(...WRITE)
  @Post('schedules')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'Create a scheduled report (daily|weekly|monthly). Auth is revalidated on each run and before delivery; assignment revoke / offboard stops disclosure.',
  })
  createSchedule(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.svc.createSchedule(u, body);
  }

  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin')
  @Post('schedules/run-due')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'Process due scheduled reports (async generation). Revalidates auth; stops disclosure after assignment revoke. Ops governor only.',
  })
  runDue(@CurrentUser() _u: AuthUser) {
    return this.svc.runDueSchedules();
  }

  @Roles(...READ)
  @Get('exports')
  @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'ENT-04: list the caller\'s secure export requests (status, expiry, revoke)' })
  exports(@CurrentUser() u: AuthUser) {
    return this.svc.listExports(u);
  }

  @Roles(...WRITE)
  @Post('exports')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'ENT-04: request a secure export (authorized rows/columns, resource scope, sensitivity). May require approval. Async generation into TTL-bound artifact; formula-injection safe; audited.',
  })
  requestExport(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.svc.requestExport(u, body);
  }

  @Roles(...WRITE)
  @Post('exports/:id/approve')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Approve a pending export (second person; then async generation)' })
  approve(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.approveExport(u, id);
  }

  @Roles(...WRITE)
  @Post('exports/:id/revoke')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Revoke an export (drops artifact; download denied thereafter; audited)' })
  revoke(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { reason?: string }) {
    return this.svc.revokeExport(u, id, body ?? {});
  }

  @Roles(...READ)
  @Get('exports/:id/download')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'UTF-8 CSV', content: { 'text/csv': { schema: { type: 'string' } } } })
  @ApiOperation({
    summary:
      'Secure download: revalidates auth + token + expiry + revoke. Denied after offboard/assignment revoke. Download audited.',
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
}
