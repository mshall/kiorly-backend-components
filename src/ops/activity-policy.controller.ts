import { Body, Controller, Get, Param, Post, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { ACTIVITY_POLICY_READ_ROLES, ACTIVITY_POLICY_WRITE_ROLES } from './activity-policy';
import { ActivityPolicyService } from './activity-policy.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

/**
 * R10-19 — Configurable activity policies (authorized CC workflows).
 * OFF unless CONTROL_CENTER_ACTIVITY_POLICY_ENABLED=true.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/activity-policies')
export class ActivityPolicyController {
  constructor(private readonly svc: ActivityPolicyService) {}

  @Roles(...ACTIVITY_POLICY_READ_ROLES)
  @Get('defaults')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'R10-19: proposed default activity thresholds / meaningful kinds / milestones (not immutable)',
  })
  defaults(@CurrentUser() u: AuthUser, @Query('vertical') vertical?: string) {
    return this.svc.defaults(u, vertical ?? 'ALL');
  }

  @Roles(...ACTIVITY_POLICY_READ_ROLES)
  @Get()
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R10-19/R11-02: list versioned activity policies (assignment-preserving market/vertical scope)' })
  list(@CurrentUser() u: AuthUser, @Query() q: Record<string, string>) {
    return this.svc.list(u, q);
  }

  @Roles(...ACTIVITY_POLICY_WRITE_ROLES)
  @Post()
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R10-19/R11-02: create a DRAFT activity policy version (authorized CC workflow; resource ABAC)' })
  create(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.svc.createDraft(u, body);
  }

  @Roles(...ACTIVITY_POLICY_WRITE_ROLES)
  @Post(':id/activate')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'R10-19: activate a draft (retires prior ACTIVE for market+vertical); marker → AUTHORIZED' })
  activate(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.svc.activate(u, id);
  }

  @Roles(...ACTIVITY_POLICY_READ_ROLES)
  @Post('classify')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'R10-19: classify activity bucket from optional ActivitySignalPort-shaped input; ACTIVITY_UNKNOWN when unavailable (no invent)',
  })
  classify(@CurrentUser() u: AuthUser, @Body() body: Record<string, unknown>) {
    return this.svc.classify(u, body as Parameters<ActivityPolicyService['classify']>[1]);
  }
}
