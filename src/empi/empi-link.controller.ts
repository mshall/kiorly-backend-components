import { Body, Controller, Get, HttpCode, Param, Post, Query, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { AuthUser, CurrentUser, Public } from '../common/auth';
import { RequiresFlag } from '../control-plane/control-plane-public';
import { PassportPartnerAuthService, type PassportPartnerReq } from '../passport/passport-public';
import { EmpiLinkService } from './empi-link.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;

class LinkRequestBody {
  @IsString() @MaxLength(100) jti!: string;
  @IsString() @MaxLength(100) localPatientRef!: string;
}
class LocalRefBody {
  @IsString() @MaxLength(100) localPatientRef!: string;
  @IsOptional() @IsString() @MaxLength(200) reason?: string;
}
class LinkDecisionBody {
  @IsIn(['approve', 'deny']) decision!: 'approve' | 'deny';
}
class WithdrawBody {
  @IsOptional() @IsString() @MaxLength(64) dependantId?: string;
}

/**
 * Provider side of identity linking (signed partner request, the same credentials and replay protection as the passport redeem route).
 * The organisation is always the authenticated one. There is no search by name, phone or birth date, and the master identity id is never returned.
 */
@ApiTags('partner')
@Controller('partner/empi')
@RequiresFlag('kiorly.health_passport')
export class EmpiPartnerController {
  constructor(private readonly auth: PassportPartnerAuthService, private readonly svc: EmpiLinkService) {}

  @Public() @Post('link-requests') @HttpCode(202)
  @ApiOperation({ summary: 'Ask to link your record to a token you just redeemed; the patient must confirm' }) @ApiOkResponse(OBJ)
  async request(@Req() req: PassportPartnerReq, @Body() b: LinkRequestBody) { return this.svc.requestLink(await this.auth.authenticate(req), b); }

  @Public() @Get('link-requests/:id') @ApiOperation({ summary: 'Poll your own link request' }) @ApiOkResponse(OBJ)
  async poll(@Req() req: PassportPartnerReq, @Param('id') id: string) { return this.svc.providerRequest(await this.auth.authenticate(req), id); }

  @Public() @Post('mappings/resolve') @HttpCode(200) @ApiOperation({ summary: 'Resolve one of your own records' }) @ApiOkResponse(OBJ)
  async resolve(@Req() req: PassportPartnerReq, @Body() b: LocalRefBody) { return this.svc.resolve(await this.auth.authenticate(req), b.localPatientRef); }

  @Public() @Get('mappings') @ApiOperation({ summary: 'Reconciliation: your own mappings and their state' }) @ApiOkResponse(OBJ)
  async list(@Req() req: PassportPartnerReq, @Query('after') after?: string) { return this.svc.list(await this.auth.authenticate(req), after); }

  @Public() @Post('mappings/suspend') @HttpCode(200) @ApiOperation({ summary: 'Suspend a disputed mapping of your own at once' }) @ApiOkResponse(OBJ)
  async suspend(@Req() req: PassportPartnerReq, @Body() b: LocalRefBody) { return this.svc.providerChange(await this.auth.authenticate(req), b.localPatientRef, 'SUSPEND', b.reason ?? ''); }

  @Public() @Post('mappings/revoke') @HttpCode(200) @ApiOperation({ summary: 'Revoke a mapping of your own' }) @ApiOkResponse(OBJ)
  async revoke(@Req() req: PassportPartnerReq, @Body() b: LocalRefBody) { return this.svc.providerChange(await this.auth.authenticate(req), b.localPatientRef, 'REVOKE', b.reason ?? ''); }
}

/** Patient side: own identity reference, link confirmations and consent withdrawal, for oneself or as current guardian. */
@ApiTags('passport')
@Controller('me/identity')
@RequiresFlag('kiorly.health_passport')
export class EmpiMeController {
  constructor(private readonly svc: EmpiLinkService) {}

  @Get() @ApiOperation({ summary: 'Your identity reference and verification level' }) @ApiOkResponse(OBJ)
  identity(@CurrentUser() u: AuthUser, @Query('dependantId') dependantId?: string): any { return this.svc.identity(u.sub, dependantId); }

  @Get('link-requests') @ApiOperation({ summary: 'Providers asking to link a record to you' }) @ApiOkResponse(OBJ)
  requests(@CurrentUser() u: AuthUser) { return this.svc.myRequests(u.sub); }

  @Post('link-requests/:id') @HttpCode(200) @ApiOperation({ summary: 'Confirm or refuse a link' }) @ApiOkResponse(OBJ)
  decide(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: LinkDecisionBody) { return this.svc.decide(u.sub, id, b.decision); }

  @Get('links') @ApiOperation({ summary: 'Providers whose records are linked to you' }) @ApiOkResponse(OBJ)
  links(@CurrentUser() u: AuthUser, @Query('dependantId') dependantId?: string) { return this.svc.myLinks(u.sub, dependantId); }

  @Post('links/:mappingId/revoke') @HttpCode(200) @ApiOperation({ summary: 'Withdraw a link' }) @ApiOkResponse(OBJ)
  withdraw(@CurrentUser() u: AuthUser, @Param('mappingId') id: string, @Body() b: WithdrawBody) { return this.svc.withdraw(u.sub, id, b.dependantId); }
}
