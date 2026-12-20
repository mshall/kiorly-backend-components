import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { OpsOnly } from '../common/auth';
import { ActorDirectoryService } from './actor-directory.service';

const LIST = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } } as const;

@ApiTags('control-plane')
@Controller('admin/actors')
export class ActorDirectoryController {
  constructor(private readonly actors: ActorDirectoryService) {}

  @ApiOkResponse(LIST) @OpsOnly() @Get('resolve')
  @ApiOperation({ summary: 'Display names for audit actors (read-only, internal staff only). ?ids=a,b (max 100). Returns {id, displayName, kind: PERSON | SYSTEM | UNKNOWN}; UNKNOWN falls back to the id. No e-mail, phone or roles.' })
  @ApiQuery({ name: 'ids', required: true })
  async resolve(@Query('ids') ids = '') {
    const list = ids.split(',').map((s) => s.trim()).filter(Boolean).slice(0, 100);
    return [...(await this.actors.resolve(list)).values()];
  }
}
