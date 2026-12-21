import { Body, Controller, Get, HttpCode, NotFoundException, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { AuthUser, CurrentUser, OpsOnly, SuperAdminOnly } from '../common/auth';
import { badRequest } from '../common/errors';
import { ChannelConfigService } from './channel-config.service';
import { DeadLetterService } from './dead-letter.service';
import { CHANNELS, providerSpec, type Channel } from './provider-catalog';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
class ChannelValidateBody { @IsObject() document!: Record<string, unknown> }
class ChannelTestBody { @IsOptional() @IsString() @MaxLength(300) to?: string }
class DeadLetterDecisionBody { @IsIn(['requeue', 'discard']) action!: 'requeue' | 'discard' }
const chan = (c: string): Channel => { if (!(CHANNELS as readonly string[]).includes(c)) throw badRequest('UNKNOWN_CHANNEL', `channel must be one of ${CHANNELS.join(', ')}`); return c as Channel; };

/** Ops screen API for the five channels (payments, whatsapp_messages, whatsapp_bot, email, sms). Nothing here accepts or returns a secret value. */
@ApiTags('ops')
@Controller('admin/channels')
export class ChannelConfigController {
  constructor(private readonly svc: ChannelConfigService, private readonly dead: DeadLetterService) {}

  @OpsOnly() @Get() @ApiOperation({ summary: 'CHANNEL-CFG status of the five channels: configured mode and provider, test-mode state, config problems, secret presence (SET / MISSING, never values), runtime readiness, checklist, dead-letter counts' }) @ApiOkResponse(OBJ)
  overview() { return this.svc.overview(); }

  @OpsOnly() @Get('catalogue') @ApiOperation({ summary: 'Every candidate provider per channel with the founder-supplied values (names, purposes and what to bring; no values)' }) @ApiOkResponse(OBJ)
  catalogue() { return this.svc.catalogue(); }

  @OpsOnly() @Get(':channel/:provider/checklist') @ApiOperation({ summary: 'Go-live checklist of one provider (generic template; the overview carries the live-evaluated one)' }) @ApiOkResponse(OBJ)
  checklist(@Param('channel') channel: string, @Param('provider') provider: string) { const c = chan(channel); if (!providerSpec(c, provider)) throw new NotFoundException(); return this.svc.checklist(c, provider); }

  @SuperAdminOnly() @Post('validate') @HttpCode(200) @ApiOperation({ summary: 'Validate a proposed per-environment document (nothing is stored or applied); returns paths and reasons only' }) @ApiOkResponse(OBJ)
  validate(@Body() b: ChannelValidateBody) { return this.svc.validate(b.document); }

  @SuperAdminOnly() @Post(':channel/test') @HttpCode(200) @ApiOperation({ summary: 'Safe test: messaging = allow-listed test send (mock mode: dev inbox); payments = local signature self-test, no vendor call and no payment' }) @ApiOkResponse(OBJ)
  test(@Param('channel') channel: string, @Body() b: ChannelTestBody, @CurrentUser() u: AuthUser) { return this.svc.test(chan(channel), b.to, u.sub); }

  @OpsOnly() @Get('dead-letters/list') @ApiOperation({ summary: 'Dead-letter and retry ledger (no recipient, no body)' }) @ApiOkResponse({ schema: { type: 'array', items: { type: 'object', additionalProperties: true } } })
  deadLetters(@Query('status') status?: string) { return this.dead.list(status && /^[A-Z_]{3,20}$/.test(status) ? status : undefined); }

  @SuperAdminOnly() @Post('dead-letters/:id') @HttpCode(200) @ApiOperation({ summary: 'Requeue (back through consent, quiet hours and templates) or discard one dead letter' }) @ApiOkResponse(OBJ)
  async decide(@Param('id') id: string, @Body() b: DeadLetterDecisionBody, @CurrentUser() u: AuthUser) { const r = b.action === 'requeue' ? await this.dead.requeue(id, u.sub) : await this.dead.discard(id, u.sub); if (!r) throw new NotFoundException(); return r; }
}
