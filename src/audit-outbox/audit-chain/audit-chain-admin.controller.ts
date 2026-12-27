import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles, StepUp, SUPER_ADMIN_ROLES } from '../../common/auth';
import { CommsAdminService } from '../../comms/comms-admin.service';
import { InternalDashboardsService } from '../../ops/internal-dashboards.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;

/**
 * P12-30-B owner-only chain admin slice: the two comms audit routes lifted out of `CommsAdminController` (which keeps every other admin/comms route).
 * Same controller path (`admin/comms`), same HTTP methods/paths, same `@Roles` gates (verify ops_admin+super_admin; seal super_admin), same generic OBJ
 * response, same operationIds and summaries, same delegation (`CommsAdminService.auditChain` -> owner-bound `CommsAuditChain`).
 */
@ApiTags('ops')
@Controller('admin/comms')
export class CommsAuditAdminController {
  constructor(private readonly svc: CommsAdminService) {}

  @Roles('ops_admin', 'super_admin') @Get('audit/verify') @ApiOkResponse(OBJ) @ApiOperation({ operationId: 'CommsAdminController_verifyAudit', summary: 'E48: verify the hash chain over the communication audit records; names the first failing segment' })
  verifyAudit() { return this.svc.auditChain.verify(); }

  @Roles('super_admin') @Post('audit/seal') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ operationId: 'CommsAdminController_sealAudit', summary: 'E48: seal communication audit records older than one minute now (also runs hourly)' })
  sealAudit(@CurrentUser() u: AuthUser) { return this.svc.auditChain.seal(u.sub); }
}

/**
 * P12-30-B owner-only chain admin slice: `admin/internal/legal/seal-verify` lifted out of `InternalDashboardsController` (which keeps every other
 * admin/internal route). Same controller path (`admin/internal`), same POST `legal/seal-verify` HTTP 200, same super-admin roles + `@StepUp()` gate, same
 * generic OBJ response, same operationId/summary and the same delegation to `InternalDashboardsService.sealVerify(u)` (verify chain `kiorly` then the
 * `internal.audit_seal_verified` row).
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal')
export class LegalSealVerifyAdminController {
  constructor(private readonly svc: InternalDashboardsService) {}

  @Roles(...SUPER_ADMIN_ROLES) @StepUp() @Post('legal/seal-verify') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ operationId: 'InternalDashboardsController_sealVerify', summary: 'Legal: verify the audit-log seal chain (fresh MFA step-up; audited)' })
  sealVerify(@CurrentUser() u: AuthUser) { return this.svc.sealVerify(u); }
}
