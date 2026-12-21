import { Controller, Get, Query } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, Roles, SUPER_ADMIN_ROLES, type AuthUser } from '../common/auth';
import { parseFilters } from './ops-queue-board';
import { OpsQueueBoardService } from './ops-queue-board.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

@ApiTags('internal back office')
@ApiBearerAuth()
@Controller('admin/internal/control-center')
export class OpsQueueBoardController {
  constructor(private readonly svc: OpsQueueBoardService) {}

  @Roles(...SUPER_ADMIN_ROLES, 'ops_admin', 'finance', 'support')
  @Get('queue-board')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Operations Center: existing domain queues the caller may open, with count, oldest item, owners (mine / unassigned) and SLA badge from domain deadlines; filters workspace, owner (mine|unassigned), sla (breached|at_risk), market. Read-only and audited; decisions stay on each domain route' })
  board(@CurrentUser() u: AuthUser, @Query() q: Record<string, unknown>) {
    return this.svc.board(u, parseFilters(q ?? {}, u.roles, process.env, u.assignments));
  }
}
