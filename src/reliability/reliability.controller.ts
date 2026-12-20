import { Body, Controller, Get, HttpCode, Param, Post, Put, Query, Req, applyDecorators } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiTags, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Max, MaxLength, Min } from 'class-validator';
import { AuthUser, CurrentUser, OPS_ROLES, Public, Roles } from '../common/auth';
import { PassportPartnerAuthService, type PassportPartnerReq } from '../passport/passport-public';
import { CONDUCT_CATEGORIES, DISPUTE_REASONS, EXCUSE_CODES } from './reliability-core';
import { ReliabilityService } from './reliability.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const LIST = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } } as const;
const SIGNED = () => applyDecorators(
  ApiHeader({ name: 'X-Kiorly-Client-Key', required: true, description: 'Product client key (Kiorly Clinic key, or the registered Dental or Radiology key)' }),
  ApiHeader({ name: 'X-Kiorly-Timestamp', required: true, description: 'Unix milliseconds' }),
  ApiHeader({ name: 'X-Kiorly-Nonce', required: true, description: 'One-time value; a replay is 401' }),
  ApiHeader({ name: 'X-Kiorly-Signature', required: true, description: 'Kiorly request HMAC over method, path and body hash' }),
  ApiHeader({ name: 'X-Kiorly-Org-Ref', required: false, description: 'Clinic: the organisation (required). Dental and Radiology: optional, must equal the registration' }),
  ApiUnauthorizedResponse({ description: 'Unsigned, unknown key, wrong secret, stale or replayed signature' }),
);

export class ReliabilityBookingRefBody { @IsString() @MaxLength(128) bookingRef!: string }
export class ReliabilityExcuseBody extends ReliabilityBookingRefBody { @IsIn(EXCUSE_CODES as unknown as string[]) excuseCode!: string }
export class ReliabilityConductBody extends ReliabilityBookingRefBody { @IsIn(CONDUCT_CATEGORIES as unknown as string[]) category!: string; @IsOptional() @IsString() @MaxLength(500) note?: string }
export class ReliabilityDisputeBody { @IsIn(DISPUTE_REASONS as unknown as string[]) reasonCode!: string; @IsOptional() @IsString() @MaxLength(300) note?: string }
export class ReliabilityBadgeBody { @IsBoolean() visible!: boolean }
export class ReliabilityAppealBody { @IsString() @MaxLength(1000) note!: string }
export class ReliabilityDecisionBody { @IsIn(['UPHOLD', 'REJECT']) decision!: string; @IsString() @MaxLength(500) reason!: string }
export class ReliabilityConductActionBody { @IsIn(['WARN', 'SUSPEND', 'DISMISS']) action!: string; @IsString() @MaxLength(500) reason!: string; @IsOptional() @IsInt() @Min(1) @Max(365) days?: number }
export class ReliabilityAppealDecisionBody { @IsIn(['LIFT', 'UPHOLD']) decision!: string; @IsString() @MaxLength(500) reason!: string }
export class ReliabilityConfigBody {
  @IsString() @MaxLength(300) reason!: string;
  @IsOptional() @IsInt() windowBookings?: number;
  @IsOptional() @IsInt() windowMonths?: number;
  @IsOptional() @IsInt() newPatientMinBookings?: number;
  @IsOptional() @IsObject() lateCancelHours?: Record<string, number>;
  @IsOptional() @IsInt() depositNoShowThreshold?: number;
  @IsOptional() @IsInt() depositAmountMinor?: number;
  @IsOptional() @IsInt() badgeMinAttended?: number;
  @IsOptional() @IsBoolean() shareAcrossProviders?: boolean;
  @IsOptional() @IsObject() wording?: Record<string, { en: string; ar: string }>;
}

/** The patient's own record (Kiorly app, AR/EN). */
@ApiTags('reliability')
@Controller('me')
export class ReliabilityPatientController {
  constructor(private readonly svc: ReliabilityService) {}
  @Get('reliability') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'My reliability record: the facts, the indicator a provider would see, the valued-patient badge and any account decision (kiorly.patient_reliability)' })
  mine(@CurrentUser() u: AuthUser) { return this.svc.mine(u.sub); }
  @Post('reliability/entries/:id/dispute') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Dispute one entry; it is excluded while under review' })
  dispute(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReliabilityDisputeBody) { return this.svc.dispute(u.sub, id, b); }
  @Put('reliability/badge') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Show or hide my valued-patient badge to providers I book with (kiorly.valued_patient_badge)' })
  badge(@CurrentUser() u: AuthUser, @Body() b: ReliabilityBadgeBody) { return this.svc.setBadgeConsent(u.sub, b.visible); }
  @Post('account-sanctions/:id/appeal') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Appeal a warning or suspension' })
  appeal(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReliabilityAppealBody) { return this.svc.appeal(u.sub, id, b.note); }
}

/** Signed product calls (Clinic, Nurse, Physio, Dental, Radiology): organisation-scoped, for a patient booking or booked with the caller only. */
@ApiTags('partner')
@Controller('vertical/reliability')
export class ReliabilityVerticalController {
  constructor(private readonly auth: PassportPartnerAuthService, private readonly svc: ReliabilityService) {}
  @Public() @SIGNED() @Post('indicator') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'The simple reliability indicator for the patient of one active booking at the calling organisation (RELIABLE | NEW | NOTE with factual text). Audited. Never public.' })
  async indicator(@Req() req: PassportPartnerReq, @Body() b: ReliabilityBookingRefBody) { const a = await this.auth.authenticate(req); return this.svc.indicator(a, b.bookingRef); }
  @Public() @SIGNED() @Post('excuse') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Mark a no-show or late cancellation at your organisation as excused (patient illness, provider fault)' })
  async excuse(@Req() req: PassportPartnerReq, @Body() b: ReliabilityExcuseBody) { const a = await this.auth.authenticate(req); return this.svc.excuse(a, b); }
  @Public() @SIGNED() @Post('badge') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Recognise a patient who attended at your organisation as a valued patient (positive only; shown only with the patient\'s consent)' })
  async badge(@Req() req: PassportPartnerReq, @Body() b: ReliabilityBookingRefBody) { const a = await this.auth.authenticate(req); return this.svc.grantBadge(a, b); }
  @Public() @SIGNED() @Post('conduct-reports') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Privately report harassment or abuse to Kiorly Trust & Safety; never shown on any profile' })
  async conduct(@Req() req: PassportPartnerReq, @Body() b: ReliabilityConductBody) { const a = await this.auth.authenticate(req); return this.svc.conductReport(a, b); }
}

/** Ops console: disputes, conduct cases, appeals, configuration and audited look-ups. */
@ApiTags('ops')
@Roles(...OPS_ROLES)
@Controller('admin/reliability')
export class ReliabilityOpsController {
  constructor(private readonly svc: ReliabilityService) {}
  @Get('config') @ApiOkResponse(OBJ) config() { return this.svc.rules(); }
  @Put('config') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Thresholds, windows and AR/EN wording (audited with a reason)' })
  setConfig(@CurrentUser() u: AuthUser, @Body() b: ReliabilityConfigBody) { return this.svc.updateRules(u.sub, b); }
  @Get('disputes') @ApiOkResponse(LIST) disputes(@Query('status') status?: string) { return this.svc.disputes(status || 'OPEN'); }
  @Post('disputes/:id/resolve') @HttpCode(200) @ApiOkResponse(OBJ) resolve(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReliabilityDecisionBody) { return this.svc.resolveDispute(u.sub, id, b); }
  @Get('conduct') @ApiOkResponse(LIST) conduct(@Query('status') status?: string) { return this.svc.conduct(status || 'OPEN'); }
  @Post('conduct/:id/decide') @HttpCode(200) @ApiOkResponse(OBJ) decide(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReliabilityConductActionBody) { return this.svc.actOnConduct(u.sub, id, b); }
  @Get('sanctions') @ApiOkResponse(LIST) sanctions(@Query('status') status?: string) { return this.svc.sanctions(status || 'APPEALED'); }
  @Post('sanctions/:id/appeal-decision') @HttpCode(200) @ApiOkResponse(OBJ) appeal(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: ReliabilityAppealDecisionBody) { return this.svc.decideAppeal(u.sub, id, b); }
  @Get('patients/:sub') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'One patient\'s record for a dispute or support case (reason required, audited)' })
  record(@CurrentUser() u: AuthUser, @Param('sub') sub: string, @Query('reason') reason?: string) { return this.svc.opsRecord(u.sub, sub, reason); }
  @Get('patients/:sub/preview') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'What a provider would see for this patient (audited)' })
  preview(@CurrentUser() u: AuthUser, @Param('sub') sub: string) { return this.svc.preview(u.sub, sub); }
  @Get('audit') @ApiOkResponse(LIST) audit(@Query('take') take?: string) { return this.svc.audits(Number(take) || 100); }
}
