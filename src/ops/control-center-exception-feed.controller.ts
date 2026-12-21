import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../common/auth';
import { EXCEPTION_FEED_ROLES, ControlCenterExceptionFeedService } from './control-center-exception-feed.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

/** Executive exception feed (M-2 adapter). OFF unless catalogue flag control_center.exception_feed_v1 is effective; read-only, no automatic action. */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/exceptions')
export class ControlCenterExceptionFeedController {
  constructor(private readonly svc: ControlCenterExceptionFeedService) {}

  @Roles(...EXCEPTION_FEED_ROLES)
  @Get('feed')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'Management by exception: ranked top-N exceptions for one role feed (platform_owner, marketplace_leadership, business_leadership, finance, operations, security, regional), built only from Operations Center queues the caller may open; read-only, advisory next action, no automatic action; flag control_center.exception_feed_v1 OFF answers status DISABLED with no items',
  })
  feed(@CurrentUser() u: AuthUser, @Query() q: Record<string, unknown>) {
    return this.svc.feed(u, q ?? {});
  }
}
