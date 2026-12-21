import { Body, Controller, Get, Param, Patch, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../common/auth';
import { badRequest } from '../common/errors';
import { ControlCenterCostLinesService } from './control-center-cost-lines.service';
import { ControlCenterRevenueFeedService } from './control-center-revenue-feed.service';
import { applyFeedToView } from './control-center-revenue-feed';
import { jsonSafe, parsePeriod, toCostLineInput } from './control-center-unit-economics-wire';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const ARR = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } };

/**
 * Roles that may read the cost view (plus the finance scope GLOBAL_FINANCIAL_GOVERNANCE:read, enforced by FinanceScopeGuard and the service).
 * The route is GLOBAL (platform-wide cost): product supers and Business finance seats are refused by the workspace gate, like the Pay rails, so they are not listed.
 */
export const UNIT_ECONOMICS_READ_ROLES = ['platform_owner', 'super_admin', 'ops_admin', 'finance'] as const;
/** Roles that may submit, amend or decide (GLOBAL_FINANCIAL_GOVERNANCE:write; maker and checker must differ). */
export const UNIT_ECONOMICS_WRITE_ROLES = ['platform_owner', 'super_admin', 'ops_admin', 'finance'] as const;

/**
 * Unit economics and manual cost lines (strategic slice 2). Finance route prefix admin/internal/control-center/unit-economics = GLOBAL_FINANCIAL_GOVERNANCE.
 * OFF (404) unless CONTROL_CENTER_UNIT_ECONOMICS_ENABLED=true. No Pay ledger write, no money movement, no AI.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/unit-economics')
export class ControlCenterUnitEconomicsController {
  constructor(private readonly svc: ControlCenterCostLinesService, private readonly revenue: ControlCenterRevenueFeedService) {}

  @Roles(...UNIT_ECONOMICS_READ_ROLES)
  @Get('contribution')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Unit economics: contribution for one period (YYYY-MM) = authoritative revenue (signed product billing reads or captured history, plus net marketplace commission accruals) minus approved manual cost lines, per currency, never summed across currencies. Incomplete revenue is flagged as a lower bound and contribution is UNAVAILABLE (never zero); labelled CONTRIBUTION_MARGIN_NOT_NET_PROFIT; carries revenueFeed with source, as-of, freshness, coverage and definition' })
  async contribution(@CurrentUser() u: AuthUser, @Query('period') period: string) {
    const p = parsePeriod(period);
    this.svc.assertReadable(u);
    const feed = await this.revenue.feed(p);
    const view = (await this.svc.contribution(u, p, feed.lines)) as Record<string, unknown>;
    const { lines: _lines, ...feedMeta } = feed;
    return jsonSafe({ ...applyFeedToView(view, feed), revenueFeed: feedMeta });
  }

  @Roles(...UNIT_ECONOMICS_WRITE_ROLES)
  @Post('revenue-snapshots/capture')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Unit economics: capture the current month per-subscription revenue facts from the signed product billing reads into history (idempotent per month and subscription; reads only, no ledger write, audited)' })
  async capture(@CurrentUser() u: AuthUser) {
    return jsonSafe(await this.revenue.capture(u));
  }

  @Roles(...UNIT_ECONOMICS_READ_ROLES)
  @Get('cost-lines')
  @ApiOkResponse(ARR)
  @ApiOperation({ summary: 'Unit economics: manual cost lines of one period (any status, at most 500); amounts as digit strings in minor units' })
  async list(@CurrentUser() u: AuthUser, @Query('period') period: string) {
    return jsonSafe(await this.svc.list(u, parsePeriod(period)));
  }

  @Roles(...UNIT_ECONOMICS_WRITE_ROLES)
  @Post('cost-lines')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Unit economics: submit a manual cost line (PENDING_CHECK, maker recorded, audited); compensation and person-level data refused; corrections point at an approved line' })
  async submit(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return jsonSafe(await this.svc.submit(u, toCostLineInput(body)));
  }

  @Roles(...UNIT_ECONOMICS_WRITE_ROLES)
  @Patch('cost-lines/:id')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Unit economics: amend a pending cost line (maker only); approved lines are immutable, submit a dated correction instead' })
  async amend(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: Record<string, unknown>) {
    return jsonSafe(await this.svc.amendPending(u, id, toCostLineInput(body)));
  }

  @Roles(...UNIT_ECONOMICS_WRITE_ROLES)
  @Post('cost-lines/:id/decision')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Unit economics: checker approves or rejects a pending cost line; the maker can never decide their own line; content hash stored at approval; audited' })
  async decide(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() body: { decision?: string; reason?: string }) {
    const d = body?.decision;
    if (d !== 'APPROVE' && d !== 'REJECT') throw badRequest('DECISION_INVALID', 'decision must be APPROVE or REJECT', { field: 'decision' });
    return jsonSafe(await this.svc.decide(u, id, d, typeof body.reason === 'string' ? body.reason : undefined));
  }
}
