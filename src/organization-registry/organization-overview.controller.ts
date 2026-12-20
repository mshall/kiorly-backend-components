import { Controller, Get, Param } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../common/auth';
import { IDENTITY_ROLES } from './identity-access';
import { OrganizationOverviewService } from './organization-overview.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;

@ApiTags('identity')
@Controller('identity')
@Roles(...IDENTITY_ROLES)
export class OrganizationOverviewController {
  constructor(private readonly svc: OrganizationOverviewService) {}

  @Get('organizations/:id/overview')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Organization overview (read only, audited): identity, branches and facilities, verification, product mappings, marketplace participation through exact mappings, and where subscriptions live. Organization stewards and super admin' })
  overview(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.overview(u, id); }
}
