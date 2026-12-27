import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/auth';
import { EffectiveFlagsDto } from './control-plane.dto';
import { effectiveFlags } from './effective-flags';
import { SnapshotFlagsService } from './snapshot-flags.service';

/** `GET flags/effective` on a process that reads flags from the signed snapshot (same path and same body as the owner controller; one shared `effectiveFlags`). */
@ApiTags('control-plane')
@Controller()
export class SnapshotEffectiveFlagsController {
  constructor(private readonly flags: SnapshotFlagsService) {}

  @ApiOkResponse({ type: EffectiveFlagsDto })
  @Public() @Get('flags/effective')
  @ApiOperation({ summary: 'Effective state of every Kiorly flag (for web/mobile to hide entry points), from the signed snapshot' })
  effective(@Query('market') market = 'EG') {
    return effectiveFlags(this.flags, market);
  }
}
