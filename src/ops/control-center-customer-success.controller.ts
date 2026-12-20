import { Body, Controller, Get, Header, Param, Patch, Post, Put, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { CS_ACCOUNT_WRITE_ROLES, CS_EXPORT_ROLES, CS_READ_ROLES, CS_REPORT_ROLES, CS_TASK_WRITE_ROLES } from './control-center-customer-success';
import { ControlCenterCustomerSuccessService } from './control-center-customer-success.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };

/**
 * Kiorly for Business Customer Success Center (Control Center, business workspace). Kiorly department seats listed in @Roles are decided by their
 * allow-lists (auth/kiorly-roles.ts, auth/internal-roles.ts); the service re-checks capabilities and scope. OFF unless CONTROL_CENTER_CUSTOMER_SUCCESS_ENABLED=true.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/customer-success')
export class ControlCenterCustomerSuccessController {
  constructor(private readonly svc: ControlCenterCustomerSuccessService) {}

  @Roles(...CS_READ_ROLES) @Get('overview') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Customer Success: Business org portfolio with deterministic health indicators (documented source + formula), ownership, onboarding, adoption, renewals/trials; filters health, owner (me|unassigned|sub), product, q; audited' })
  overview(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) { return this.svc.overview(u, q); }

  @Roles(...CS_READ_ROLES) @Get('orgs/:orgRef') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Customer Success: one organisation — indicators, activation milestones, onboarding progress, adoption, renewal/trial windows, support load and CS tasks; out of scope ⇒ 404; audited' })
  org(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string) { return this.svc.org(u, orgRef); }

  @Roles(...CS_READ_ROLES) @Get('adoption') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'OPS-02 Product Adoption Analytics: vertical-specific activation milestones and operational usage projection (Clinic/Dental/Pharmacy/Lab/Radiology/Nursing); OFF unless CONTROL_CENTER_PRODUCT_ADOPTION_ENABLED; no clinical payloads; audited' })
  adoption(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) { return this.svc.adoption(u, q); }

  @Roles(...CS_ACCOUNT_WRITE_ROLES) @Put('orgs/:orgRef/account') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Customer Success: set the CS owner and CS-recorded renewal / trial-end dates (send revision once the account exists; 409 REVISION_CONFLICT); admin-writes kill switch; audited before/after' })
  account(@CurrentUser() u: AuthUser, @Param('orgRef') orgRef: string, @Body() body: Record<string, unknown>) { return this.svc.updateAccount(u, orgRef, body); }

  @Roles(...CS_READ_ROLES) @Get('tasks') @ApiOkResponse(ARR) @ApiOperation({ summary: 'Customer Success: tasks and escalations in scope (status open|all|<STATUS>, kind, assignee me|unassigned|sub, orgRef); overdue flag computed from dueAt' })
  tasks(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) { return this.svc.listTasks(u, q); }

  @Roles(...CS_TASK_WRITE_ROLES) @Post('tasks') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Customer Success: create a task or escalation (escalations need a reason; default due date from the priority SLA); free-text PHI heuristic blocks the title; audited' })
  createTask(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) { return this.svc.createTask(u, body); }

  @Roles(...CS_TASK_WRITE_ROLES) @Patch('tasks/:id') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Customer Success: transition, reassign, reprioritise or escalate (escalate:true raises the level) a task; requires the current revision (409 REVISION_CONFLICT); audited' })
  patchTask(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) { return this.svc.patchTask(u, id, body); }

  @Roles(...CS_REPORT_ROLES) @Get('reports/:kind') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Customer Success: authorized report (portfolio | renewals | escalations | onboarding | adoption) over the caller\'s scope; organisation references only, no patient data; audited' })
  report(@CurrentUser() u: AuthUser, @Param('kind') kind: string) { return this.svc.report(u, kind); }

  @Roles(...CS_EXPORT_ROLES) @Get('reports/:kind/export.csv') @Header('Content-Type', 'text/csv; charset=utf-8') @Header('Cache-Control', 'no-store')
  @ApiOkResponse({ description: 'UTF-8 CSV with a BOM', content: { 'text/csv': { schema: { type: 'string' } } } })
  @ApiOperation({ summary: 'Customer Success: CSV export of a report (admin seats only; formula-injection safe; audited)' })
  async reportCsv(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Res({ passthrough: true }) res: { setHeader(k: string, v: string): void }) {
    const csv = await this.svc.reportCsv(u, kind);
    res.setHeader('Content-Disposition', `attachment; filename="kiorly-customer-success-${kind}-${new Date().toISOString().slice(0, 10)}.csv"`);
    return csv;
  }
}
