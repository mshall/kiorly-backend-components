import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { FamilyHubService } from './family-hub.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const KEY = /^(self|dep:[A-Za-z0-9_-]{1,64}|grant:[A-Za-z0-9_-]{1,64}|pay:[A-Za-z0-9_-]{1,64})$/;

export class FamilyHubPersonQuery { @IsOptional() @Matches(KEY) person?: string }
export class FamilyHubPreflightBody {
  @IsOptional() @Matches(KEY) person?: string;
  @IsIn(['VIEW', 'BOOK', 'PAY', 'RESHARE']) permission!: string;
  @IsOptional() @IsString() @MaxLength(16) stamp?: string;
}
export class FamilyHubQueuedAction {
  @IsString() @MaxLength(64) id!: string;
  @IsString() @MaxLength(80) person!: string;
  @IsString() @MaxLength(16) permission!: string;
  @IsOptional() @IsString() @MaxLength(16) stamp?: string;
}
export class FamilyHubRecheckBody { @IsArray() @ArrayMaxSize(50) @ValidateNested({ each: true }) @Type(() => FamilyHubQueuedAction) actions!: FamilyHubQueuedAction[] }
export class FamilyHubInviteBody {
  @IsIn(['CO_GUARDIAN', 'PAYER']) kind!: 'CO_GUARDIAN' | 'PAYER';
  @IsString() @MaxLength(24) phone!: string;
  @IsArray() @ArrayMaxSize(4) @IsString({ each: true }) permissions!: string[];
  @IsInt() @Min(1) @Max(365) days!: number;
}
export class FamilyHubPayerBody { @IsString() @MaxLength(24) phone!: string; @IsInt() @Min(1) @Max(365) days!: number }
export class FamilyHubRespondBody { @IsBoolean() accept!: boolean }
export class FamilyHubDelegateBody { @IsArray() @ArrayMaxSize(3) @IsString({ each: true }) permissions!: string[] }
export class FamilyHubVerifyBody { @IsString() @MaxLength(120) evidenceRef!: string }

/** V7-D section 06: Family Health Hub (flag kiorly.family_hub, launch-locked). The caller is always the signed-in account; a person is only ever named by an opaque key. */
@ApiTags('family-hub')
@Controller('me/family-hub')
export class FamilyHubController {
  constructor(private readonly svc: FamilyHubService) {}

  @Get('overview') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Permitted upcoming appointments, documents, payments, reminders, insurance expiry, requests and schedule conflicts for every person you may reach (or one, with ?person=)' })
  overview(@CurrentUser() u: AuthUser, @Query() q: FamilyHubPersonQuery) { return this.svc.overview(u.sub, q); }

  @Post('preflight') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Before an add, upload, share or pay: names the active subject and checks the permission now. 404 PERSON_NOT_AVAILABLE for any person you cannot reach.' })
  preflight(@CurrentUser() u: AuthUser, @Body() b: FamilyHubPreflightBody) { return this.svc.preflight(u.sub, b); }

  @Post('recheck') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Re-check queued or in-flight actions against current authority; denied ones tell the client to clear its caches for that person' })
  recheck(@CurrentUser() u: AuthUser, @Body() b: FamilyHubRecheckBody) { return this.svc.recheck(u.sub, b.actions); }

  @Get('authorities') @ApiOkResponse(OBJ) authorities(@CurrentUser() u: AuthUser) { return this.svc.authorities(u.sub); }
  @Post('dependants/:id/invitations') @HttpCode(201) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'The verified guardian invites a second guardian or a payer for a dependant' })
  invite(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: FamilyHubInviteBody) { return this.svc.inviteForDependant(u.sub, id, b); }
  @Post('payers') @HttpCode(201) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Let someone pay for you without any access to your care' })
  payer(@CurrentUser() u: AuthUser, @Body() b: FamilyHubPayerBody) { return this.svc.invitePayer(u.sub, b); }
  @Post('requests/:id/respond') @HttpCode(200) @ApiOkResponse(OBJ) respond(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: FamilyHubRespondBody) { return this.svc.respond(u.sub, id, b.accept); }
  @Delete('authorities/:id') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Revoke at once (owner or holder)' })
  revoke(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.revoke(u.sub, id); }
  @Put('delegations/:id/permissions') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'The owner sets book, pay and reshare for a delegate separately' })
  delegate(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: FamilyHubDelegateBody) { return this.svc.setDelegatePermissions(u.sub, id, b.permissions); }
}

@ApiTags('ops')
@Roles('ops_admin', 'super_admin')
@Controller('ops/family-hub')
export class FamilyHubOpsController {
  constructor(private readonly svc: FamilyHubService) {}
  @Get('pending-verification') @ApiOkResponse({ schema: { type: 'array', items: { type: 'object', additionalProperties: true } } }) pending() { return this.svc.pendingVerification(); }
  @Post('authorities/:id/verify') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Record that guardianship evidence was seen (reference only). A second guardian holds nothing until then.' })
  verify(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: FamilyHubVerifyBody) { return this.svc.verify(u.sub, id, b.evidenceRef); }
}
