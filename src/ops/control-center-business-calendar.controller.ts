import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { CALENDAR_READ_ROLES } from './control-center-business-calendar';
import { ControlCenterBusinessCalendarService } from './control-center-business-calendar.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

/**
 * R11-21 Unified Business Calendar — orchestration read over existing SoRs.
 * SHARED shell; assignment-preserving ABAC in the service.
 * OFF unless CONTROL_CENTER_BUSINESS_CALENDAR_ENABLED=true.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center/calendar')
export class ControlCenterBusinessCalendarController {
  constructor(private readonly svc: ControlCenterBusinessCalendarService) {}

  @Roles(...CALENDAR_READ_ROLES)
  @Get('catalogue')
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'R11-21 Unified Business Calendar catalogue of authoritative sources. No second calendar SoR. OFF unless CONTROL_CENTER_BUSINESS_CALENDAR_ENABLED=true. Unavailable sources stay UNAVAILABLE.',
  })
  catalogue() {
    return this.svc.catalogue();
  }

  @Roles(...CALENDAR_READ_ROLES)
  @Get()
  @ApiOkResponse(OBJ)
  @ApiOperation({
    summary:
      'R11-21 live calendar aggregation (day/week/month/agenda, timezone, product/market/owner/status/priority). Invalid filters do not expand access. Deep-links return to the owning domain.',
  })
  query(@CurrentUser() u: AuthUser, @Query() q: Record<string, unknown>) {
    return this.svc.query(u, q);
  }
}
