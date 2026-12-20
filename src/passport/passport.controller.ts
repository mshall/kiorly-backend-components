import { Body, Controller, Get, HttpCode, Param, Post, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min } from 'class-validator';
import { AuthUser, CurrentUser } from '../common/auth';
import { RequiresFlag } from '../control-plane/control-plane-public';
import { PassportKeysGuard } from './passport-keys';
import { PassportService } from './passport.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
class PassportIssueBody {
  @IsOptional() @IsString() @MaxLength(64) dependantId?: string;
  @IsIn(['IDENTITY_SHARE', 'CHECK_IN']) purpose!: string;
  /** ANY_ON_SCAN (default) or one provider organisation id the QR is limited to. */
  @IsOptional() @IsString() @Matches(/^(ANY_ON_SCAN|[A-Za-z0-9_-]{3,64})$/) providerScope?: string;
}
class PassportDecideBody {
  @IsIn(['approve', 'deny']) decision!: 'approve' | 'deny';
  /** Approve only some of the requested fields. */
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) fields?: string[];
  @IsOptional() @IsInt() @Min(0) @Max(3650) expiresInDays?: number;
}

/** Kiorly Digital Health Passport, patient side (flag kiorly.health_passport). The QR contains only a short-lived signed token: no demographics. */
@ApiTags('passport')
@Controller('me/passport')
@RequiresFlag('kiorly.health_passport')
@UseGuards(PassportKeysGuard)
export class PassportController {
  constructor(private readonly svc: PassportService) {}

  @Post('tokens') @ApiOperation({ summary: 'Issue a kxhp1 token (120 s, single use) for yourself or, as guardian, a dependant' }) @ApiOkResponse(OBJ)
  issue(@CurrentUser() u: AuthUser, @Body() b: PassportIssueBody) { return this.svc.issue(u, b); }

  @Post('tokens/revoke-all') @HttpCode(200) @ApiOperation({ summary: 'Lost device: revoke every outstanding token and deny pending approvals' }) @ApiOkResponse(OBJ)
  revokeAll(@CurrentUser() u: AuthUser) { return this.svc.revokeAll(u.sub); }

  @Post('tokens/:jti/revoke') @HttpCode(200) @ApiOperation({ summary: 'Revoke one outstanding token' }) @ApiOkResponse(OBJ)
  revoke(@CurrentUser() u: AuthUser, @Param('jti') jti: string) { return this.svc.revokeToken(u.sub, jti); }

  @Get('shares') @ApiOperation({ summary: 'Sharing history: grants (who may read which fields) and events (ids and codes only)' }) @ApiOkResponse(OBJ)
  shares(@CurrentUser() u: AuthUser) { return this.svc.shares(u.sub); }

  @Post('shares/:id/revoke') @HttpCode(200) @ApiOperation({ summary: 'Revoke a grant: the provider\'s next scan asks for approval again' }) @ApiOkResponse(OBJ)
  revokeShare(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.svc.revokeGrant(u.sub, id); }

  @Get('pending-approvals') @ApiOperation({ summary: 'Providers waiting for your decision after scanning an IDENTITY_SHARE QR' }) @ApiOkResponse(OBJ)
  pending(@CurrentUser() u: AuthUser) { return this.svc.pendingApprovals(u.sub); }

  @Post('approvals/:id') @HttpCode(200) @ApiOperation({ summary: 'Approve (optionally a subset of the fields) or deny a pending request' }) @ApiOkResponse(OBJ)
  decide(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PassportDecideBody) { return this.svc.decide(u.sub, id, b); }
}
