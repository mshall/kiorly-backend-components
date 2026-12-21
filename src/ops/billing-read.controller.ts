import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, SUPER_ADMIN_ROLES, type AuthUser } from '../common/auth';
import { ApiError } from '../common/errors';
import { resolveMarketFilter } from './executive-dashboard';
import { BillingReadService } from './billing-read.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

const BILLING_READ_ROLES = [
  ...SUPER_ADMIN_ROLES, 'ops_admin', 'finance',
  'kiorly_admin', 'kiorly_ops', 'kiorly_finance', 'pricing_publisher',
] as const;

@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center')
export class BillingReadController {
  constructor(private readonly svc: BillingReadService) {}

  @Roles(...BILLING_READ_ROLES)
  @Get('billing-subscriptions')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'FIN-01 authoritative cross-vertical Business SaaS billing read contracts/projections. Returns vertical SoT registry (Clinic+Nurse, Pharmacy, Lab, Dental, Radiology), KPI definitions, estimated Pharmacy/Lab aggregates only when CONTROL_CENTER_EXEC_BILLING_PROJECTION_ENABLED is ON, and UNAVAILABLE slots (null, never fabricated zeros) when signed partner billing reads are unconfigured or fail. Org-count × catalogue is never labelled authoritative contracted MRR. GLOBAL / business finance scopes.',
  })
  snapshot(@CurrentUser() u: AuthUser, @Query() q: Record<string, unknown>) {
    const market = resolveMarketFilter(
      typeof q?.market === 'string' ? q.market : typeof q?.country === 'string' ? q.country : undefined,
      u.roles,
      process.env,
      u.assignments,
    );
    if (!market.ok) throw new ApiError(market.status, market.code, market.message, market.extra ?? {});
    return this.svc.snapshot(u, market.value);
  }
}
