import { Body, Controller, Get, Param, Post } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, type AuthUser } from '../common/auth';
import { badRequest } from '../common/errors';
import { EXCEPTION_FEED_ROLES } from './control-center-exception-feed.service';
import { ControlCenterExceptionLifecycleService, EXCEPTION_ACTIONS } from './control-center-exception-lifecycle.service';
import type { ActionInput, ExceptionAction } from './control-center-exception-store';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

/**
 * Durable exception lifecycle routes (Workstream C). Same prefix and role union as the feed; per-queue visibility (canSeeQueue) is enforced again in the
 * service, and a queue the caller cannot open answers like an unknown one. 404 while the catalogue flag control_center.exception_feed_v1 is OFF.
 * No automatic action: every route is a person acting, audited, with an append-only event.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/exceptions')
export class ControlCenterExceptionLifecycleController {
  constructor(private readonly svc: ControlCenterExceptionLifecycleService) {}

  @Roles(...EXCEPTION_FEED_ROLES)
  @Get('records')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Exception lifecycle: live (not yet verified) durable records of the queues the caller may open' })
  list(@CurrentUser() u: AuthUser) { return this.svc.list(u); }

  @Roles(...EXCEPTION_FEED_ROLES)
  @Get('records/:id/events')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Exception lifecycle: append-only event trail of one record (OPENED, ACKNOWLEDGED, ASSIGNED, RESOLVED, VERIFIED, DISMISSED)' })
  events(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.events(u, id); }

  @Roles(...EXCEPTION_FEED_ROLES)
  @Post('queues/:queueId/:action')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'Exception lifecycle: acknowledge | assign | resolve | verify | dismiss the live exception of one queue (created on first touch only while the rules detect it). Critical-class items need verification evidence to resolve, a different verifier, and cannot be dismissed; dismissals are time-boxed with a written justification; assignment is backed by an idempotent workflow ops task',
  })
  act(@CurrentUser() u: AuthUser, @Param('queueId') queueId: string, @Param('action') action: string, @Body() body: ActionInput) {
    const a = action.toUpperCase() as ExceptionAction;
    if (!EXCEPTION_ACTIONS.includes(a)) throw badRequest('ACTION_INVALID', 'action must be acknowledge, assign, resolve, verify or dismiss', { field: 'action' });
    return this.svc.act(u, queueId, a, body && typeof body === 'object' ? body : {});
  }
}
