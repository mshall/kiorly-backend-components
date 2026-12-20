import { Body, Controller, Delete, Get, Header, HttpCode, Param, Post, Put, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/auth';
import { SandboxService } from './sandbox.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
/** Public prospect sandbox for the Kiorly Business site (/try/). Synthetic data only; the resume token is the only credential. */
@ApiTags('sandbox')
@Controller('public/sandbox')
export class SandboxController {
  constructor(private readonly svc: SandboxService) {}
  @Public() @Post() @HttpCode(201) @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Public: create a synthetic sandbox tenant (24 h TTL). Returns the resume token once.' })
  create(@Req() req: { ip?: string }) { return this.svc.create(req.ip); }
  @Public() @Get(':token') @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Public: resume a sandbox (404 unknown, 410 expired)' })
  resume(@Param('token') t: string) { return this.svc.resume(t); }
  @Public() @Put(':token/picks') @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Public: set the synthetic picks of one sector (server-side step quota)' })
  picks(@Param('token') t: string, @Body() b: Record<string, unknown>) { return this.svc.setPicks(t, b); }
  @Public() @Put(':token/persona') @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Public: switch the demo persona (fixed cast only)' })
  persona(@Param('token') t: string, @Body() b: Record<string, unknown>) { return this.svc.setPersona(t, b); }
  @Public() @Post(':token/reset') @HttpCode(200) @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Public: wipe the sector fixtures (server-side reset quota)' })
  reset(@Param('token') t: string) { return this.svc.reset(t); }
  @Public() @Get(':token/conversion-preview') @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Public: what a conversion would copy (allowlisted join configuration only)' })
  preview(@Param('token') t: string) { return this.svc.preview(t); }
  @Public() @Delete(':token') @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Public: discard the sandbox now' })
  discard(@Param('token') t: string) { return this.svc.discard(t); }
}
