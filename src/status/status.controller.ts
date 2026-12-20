import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post, Put, Query, Req, Patch } from '@nestjs/common';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { CurrentUser, OpsOnly, Public, SuperAdminOnly, type AuthUser } from '../common/auth';
import { StatusService } from './status.service';
import { SupportService } from './support.service';
import { GUEST_CATEGORIES } from './guest-support-core';
import { IsApiLocale } from '../common/locales';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;

class ProbeBody { @IsString() @MaxLength(40) component!: string; @IsIn(['UP', 'DEGRADED', 'DOWN']) state!: string; @IsOptional() @IsInt() @Min(0) @Max(600000) latencyMs?: number; @IsOptional() @IsString() @MaxLength(60) source?: string; @IsOptional() @IsString() @MaxLength(40) measuredAt?: string }
class EventBody {
  @IsString() @MaxLength(40) component!: string; @IsIn(['INCIDENT', 'MAINTENANCE']) kind!: string; @IsIn(['DEGRADED', 'OUTAGE', 'MAINTENANCE']) impact!: string;
  @IsOptional() @IsIn(['INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'SCHEDULED']) status?: string;
  @IsString() @MinLength(3) @MaxLength(200) titleAr!: string; @IsString() @MinLength(3) @MaxLength(200) titleEn!: string;
  @IsOptional() @IsString() @MaxLength(2000) bodyAr?: string; @IsOptional() @IsString() @MaxLength(2000) bodyEn?: string;
  @IsOptional() @IsString() @MaxLength(40) startsAt?: string; @IsOptional() @IsString() @MaxLength(40) endsAt?: string; @IsOptional() @IsBoolean() published?: boolean;
}
class EventPatch { @IsOptional() @IsIn(['INVESTIGATING', 'IDENTIFIED', 'MONITORING', 'RESOLVED', 'SCHEDULED']) status?: string; @IsOptional() @IsBoolean() published?: boolean; @IsOptional() @IsString() @MaxLength(2000) bodyAr?: string; @IsOptional() @IsString() @MaxLength(2000) bodyEn?: string; @IsOptional() @IsBoolean() resolve?: boolean }
class GuestTicketBody { @IsIn([...GUEST_CATEGORIES]) category!: string; @IsString() @MaxLength(254) contact!: string; @IsOptional() @IsApiLocale() locale?: string; @IsBoolean() consent!: boolean }
class GuestLookupBody { @IsString() @MaxLength(20) ref!: string; @IsString() @MaxLength(254) contact!: string }
class TicketPatch { @IsOptional() @IsString() @MaxLength(20) status?: string; @IsOptional() @IsString() @MaxLength(128) ownerSub?: string; @IsOptional() @IsBoolean() escalate?: boolean; @IsOptional() @IsString() @MaxLength(20) complaintStatus?: string; @IsOptional() @IsString() @MaxLength(20) refundStatus?: string; @IsOptional() @IsBoolean() contacted?: boolean }
class PolicyBody { @IsOptional() @IsString() @MaxLength(200) hoursAr?: string; @IsOptional() @IsString() @MaxLength(200) hoursEn?: string; @IsOptional() @IsInt() @Min(1) @Max(720) firstResponseHours?: number; @IsOptional() @IsInt() @Min(1) @Max(90) complaintDays?: number; @IsOptional() @IsInt() @Min(1) @Max(90) refundDays?: number }

/** Public: measured component health. Nothing here is estimated; an unmeasured component says UNKNOWN. */
@ApiTags('status')
@Controller()
export class StatusPublicController {
  constructor(private readonly svc: StatusService, private readonly support: SupportService) {}

  @Public() @Get('status/components') @Header('Cache-Control', 'public, max-age=30') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Component health (identity, bookings, payments, notifications, business services, results) with freshness, incident and maintenance history; UNKNOWN when not measured. Market closure is reported separately.' })
  components(@Query('market') market = 'EG') { return this.svc.publicStatus(market); }

  @Public() @Post('status/probes') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Monitor ingestion (shared key in X-Status-Probe-Key; 404 when no key is configured)' })
  probe(@Headers('x-status-probe-key') key: string | undefined, @Body() b: ProbeBody) { this.svc.assertProbeKey(key); return this.svc.recordProbe(b); }

  @Public() @Get('support/policy') @Header('Cache-Control', 'public, max-age=60') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Approved support hours and response expectations; null until approved' })
  policy(@Query('market') market = 'EG') { return this.support.publicPolicy(market); }

  @Public() @Post('support/guest-tickets') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Guest locked out of an account (or with a complaint or refund question): open a request. Closed vocabulary, no health data; repeats answer identically' })
  open(@Body() b: GuestTicketBody, @Req() req: { ip?: string }) { return this.support.open(b, req.ip); }

  @Public() @Post('support/guest-tickets/lookup') @HttpCode(200) @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Where is my request: reference plus the contact it was opened with' })
  lookup(@Body() b: GuestLookupBody, @Req() req: { ip?: string }) { return this.support.lookup(b, req.ip); }
}

@ApiTags('ops')
@Controller('admin/status')
export class StatusAdminController {
  constructor(private readonly svc: StatusService) {}
  @OpsOnly() @Get('events') @ApiOkResponse(OBJ) events() { return this.svc.listEvents(); }
  @OpsOnly() @Post('events') @HttpCode(201) @ApiOkResponse(OBJ) create(@CurrentUser() u: AuthUser, @Body() b: EventBody) { return this.svc.createEvent(u.sub, b); }
  @OpsOnly() @Patch('events/:id') @ApiOkResponse(OBJ) update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: EventPatch) { return this.svc.updateEvent(u.sub, id, b); }
}

@ApiTags('ops')
@Controller('admin/support')
export class SupportAdminController {
  constructor(private readonly svc: SupportService) {}
  @OpsOnly() @Get('guest-tickets') @ApiOkResponse(OBJ) queue(@Query('status') status?: string) { return this.svc.queue(status); }
  @OpsOnly() @Get('guest-tickets/:id') @ApiOkResponse(OBJ) detail(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.detail(u.sub, id); }
  @OpsOnly() @Patch('guest-tickets/:id') @ApiOkResponse(OBJ) update(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: TicketPatch) { return this.svc.update(u.sub, id, b); }
  @OpsOnly() @Get('policy/:market') @ApiOkResponse(OBJ) policy(@Param('market') market: string) { return this.svc.adminPolicy(market); }
  @SuperAdminOnly() @Put('policy/:market') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Draft the support hours and response expectations; they stay unpublished until a different super administrator approves' })
  setPolicy(@CurrentUser() u: AuthUser, @Param('market') market: string, @Body() b: PolicyBody) { return this.svc.setPolicy(u.sub, market, b); }
  @SuperAdminOnly() @Post('policy/:market/approve') @HttpCode(200) @ApiOkResponse(OBJ) approve(@CurrentUser() u: AuthUser, @Param('market') market: string) { return this.svc.approvePolicy(u.sub, market); }
}
