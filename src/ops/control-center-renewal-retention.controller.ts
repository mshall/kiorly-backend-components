import { Body, Controller, Get, Header, Param, Patch, Post, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import {
  CS_ACCOUNT_WRITE_ROLES,
  CS_EXPORT_ROLES,
  CS_READ_ROLES,
  CS_REPORT_ROLES,
  CS_TASK_WRITE_ROLES,
} from './control-center-customer-success';
import { ControlCenterRenewalRetentionService } from './control-center-renewal-retention.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };

/**
 * OPS-03 Renewal & Retention Management (Final Directive §31).
 * Business workspace. OFF unless CONTROL_CENTER_RENEWAL_RETENTION_ENABLED=true.
 * Distinguishes CS_RECORDED notes/dates from FIN-01 billing UNAVAILABLE fields.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/customer-success/renewals')
export class ControlCenterRenewalRetentionController {
  constructor(private readonly svc: ControlCenterRenewalRetentionService) {}

  @Roles(...CS_READ_ROLES)
  @Get('overview')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'OPS-03: renewal calendar + upcoming renewals / expiring trials from CS-recorded dates; product billing renewalAt/grace/payment failures/churn remain UNAVAILABLE (null + reasonCode); audited',
  })
  overview(@CurrentUser() u: AuthUser) {
    return this.svc.overview(u);
  }

  @Roles(...CS_READ_ROLES)
  @Get('orgs/:orgRef')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'OPS-03: org lifecycle snapshot — CS dates (CS_RECORDED) vs FIN-01 billing projection (UNAVAILABLE until partner APIs); CS lifecycle notes; executive metric hooks',
  })
  org(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string) {
    return this.svc.org(u, orgRef);
  }

  @Roles(...CS_READ_ROLES)
  @Get('orgs/:orgRef/notes')
  @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'OPS-03: CS-recorded lifecycle notes for an org (reasons, retention offers, expansion notes)' })
  notes(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string) {
    return this.svc.listNotes(u, orgRef);
  }

  @Roles(...CS_ACCOUNT_WRITE_ROLES)
  @Post('orgs/:orgRef/notes')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'OPS-03: create a CS-recorded lifecycle note (cancel/churn/downgrade reason, retention offer, etc.). Never writes product billing SoT; admin-writes kill switch; audited',
  })
  createNote(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string, @Body() body: Record<string, unknown>) {
    return this.svc.createNote(u, orgRef, body);
  }

  @Roles(...CS_ACCOUNT_WRITE_ROLES)
  @Patch('notes/:id')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'OPS-03: update a CS lifecycle note (revision required); audited' })
  patchNote(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return this.svc.patchNote(u, id, body);
  }

  @Roles(...CS_TASK_WRITE_ROLES)
  @Post('orgs/:orgRef/follow-ups')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'OPS-03: authorized follow-up workflow — creates a Customer Success task linked to a lifecycle note (CS_RECORDED); audited',
  })
  followUp(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string, @Body() body: Record<string, unknown>) {
    return this.svc.createFollowUp(u, orgRef, body);
  }

  @Roles(...CS_REPORT_ROLES)
  @Get('reports/:kind')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'OPS-03: reports calendar | trials | retention | churn — CS_RECORDED rows; product conversion/churn metrics stay UNAVAILABLE',
  })
  report(@CurrentUser() u: AuthUser, @Param('kind') kind: string) {
    return this.svc.report(u, kind);
  }

  @Roles(...CS_EXPORT_ROLES)
  @Get('reports/:kind/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'UTF-8 CSV with a BOM', content: { 'text/csv': { schema: { type: 'string' } } } })
  @ApiOperation({ summary: 'OPS-03: CSV export of a renewal/retention report (formula-injection safe; audited)' })
  async reportCsv(
    @CurrentUser() u: AuthUser,
    @Param('kind') kind: string,
    @Res({ passthrough: true }) res: { setHeader(k: string, v: string): void },
  ) {
    const csv = await this.svc.reportCsv(u, kind);
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="kiorly-renewal-retention-${kind}-${new Date().toISOString().slice(0, 10)}.csv"`,
    );
    return csv;
  }
}
