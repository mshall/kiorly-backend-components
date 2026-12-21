import { Controller, Get, Header, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, Roles, SUPER_ADMIN_ROLES, type AuthUser } from '../common/auth';
import { ApiError } from '../common/errors';
import { parseExecutiveQuery } from './executive-dashboard';
import { ExecutiveDashboardService } from './executive-dashboard.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const CSV = { content: { 'text/csv': { schema: { type: 'string' } } } } as const;

const EXEC_ROLES = [
  ...SUPER_ADMIN_ROLES, 'ops_admin', 'finance', 'support', 'growth_admin', 'marketing', 'sales', 'legal', 'hr',
  'kiorly_admin', 'kiorly_ops', 'kiorly_marketing', 'kiorly_sales', 'kiorly_finance', 'kiorly_legal', 'kiorly_hr', 'kiorly_support', 'pricing_publisher',
] as const;

@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center')
export class ExecutiveDashboardController {
  constructor(private readonly svc: ExecutiveDashboardService) {}

  /** Post-#205: pass AuthUser.assignments into parseExecutiveQuery (allowedMarketsForPrincipal). */
  private parse(u: AuthUser, q: Record<string, unknown>) {
    const parsed = parseExecutiveQuery(q ?? {}, u.roles, process.env, u.assignments);
    if (!parsed.ok) throw new ApiError(parsed.status, parsed.code, parsed.message, parsed.extra ?? {});
    return parsed.value;
  }

  @Roles(...EXEC_ROLES)
  @Get('executive')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'FIN-02 Executive Intelligence: documented KPI definitions (formula/SoT/currency/period/TZ/freshness/scope/limitations). Marketplace GBV + gross/net commission + refunds/chargebacks/settlement; business claims; SaaS cash + optional Pharmacy/Lab estimated contracted MRR; customer/ops pack + period trends behind CONTROL_CENTER_EXEC_INTELLIGENCE_ENABLED (default OFF). Recognized MRR / NRR / GRR / ARPC / margin / CAC / LTV stay unavailable (never fabricated zeros). Filters from AuthUser.assignments. GLOBAL workspace.',
  })
  overview(@CurrentUser() u: AuthUser, @Query() q: Record<string, unknown>) {
    return this.svc.overview(u, this.parse(u, q));
  }

  @Roles(...EXEC_ROLES)
  @Get('executive/export.csv')
  @Header('Content-Type', 'text/csv; charset=utf-8')
  @Header('Cache-Control', 'no-store')
  @ApiOkResponse(CSV)
  @ApiOperation({
    summary:
      'Authorized CSV export of executive metrics (formula-injection guarded). Same filters and scopes as GET …/executive; audited.',
  })
  async exportCsv(
    @CurrentUser() u: AuthUser,
    @Query() q: Record<string, unknown>,
    @Res({ passthrough: true }) res: Response,
  ) {
    const out = await this.svc.exportCsv(u, this.parse(u, q));
    res.setHeader('Content-Disposition', `attachment; filename="${out.name}"`);
    return out.body;
  }
}
