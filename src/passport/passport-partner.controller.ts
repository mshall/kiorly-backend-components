import { Body, Controller, Get, HttpCode, Param, Post, UseGuards, Req, Res, applyDecorators } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiTags, ApiTooManyRequestsResponse, ApiUnauthorizedResponse } from '@nestjs/swagger';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, MaxLength } from 'class-validator';
import { Public } from '../common/auth';
import { RequiresFlag } from '../control-plane/control-plane-public';
import { PassportKeysGuard } from './passport-keys';
import { PassportPartnerAuthService, type PassportPartnerReq } from './passport-partner-auth.service';
import { PassportRedeemService } from './passport-redeem.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const SIGNED = () => applyDecorators(
  ApiHeader({ name: 'X-Kiorly-Client-Key', required: true, description: 'Partner client key (Clinic: the Clinic key; Pharmacy and Lab: the registered client key)' }),
  ApiHeader({ name: 'X-Kiorly-Timestamp', required: true, description: 'Unix milliseconds, within 5 minutes of the server clock' }),
  ApiHeader({ name: 'X-Kiorly-Nonce', required: true, description: 'One-time value; a replay is 401' }),
  ApiHeader({ name: 'X-Kiorly-Signature', required: true, description: 'Kiorly request HMAC over method, path and body hash (same scheme as the settlement statement route)' }),
  ApiHeader({ name: 'X-Kiorly-Org-Ref', required: false, description: 'Clinic: the tenant id (required). Pharmacy and Lab: optional, must equal the registration' }),
  ApiUnauthorizedResponse({ description: 'Unsigned, unknown key, wrong secret, stale or replayed signature' }),
  ApiTooManyRequestsResponse({ description: 'PARTNER_RATE_LIMITED or PASSPORT_RATE_LIMITED, with Retry-After' }),
);
class PassportRedeemBody {
  @IsString() @MaxLength(4096) token!: string;
  @IsIn(['CLINIC', 'PHARMACY', 'LAB', 'RADIOLOGY', 'DENTAL']) providerProduct!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(8) @IsString({ each: true }) requestedFields?: string[];
  /** Optional: refuse a token issued for another purpose. */
  @IsOptional() @IsIn(['IDENTITY_SHARE', 'CHECK_IN']) purpose?: string;
  /** Shown to the patient on the approval screen and in their history (display only, never used for access). */
  @IsOptional() @IsString() @MaxLength(80) providerName?: string;
}
type Res = { status(n: number): unknown };

/** Provider redeem route of the Kiorly Digital Health Passport (flag kiorly.health_passport). Signed Kiorly partner request; the provider organisation is the authenticated one. */
@ApiTags('partner')
@Controller('partner/passport')
@RequiresFlag('kiorly.health_passport')
@UseGuards(PassportKeysGuard)
export class PassportPartnerController {
  constructor(private readonly auth: PassportPartnerAuthService, private readonly svc: PassportRedeemService) {}

  @Public() @SIGNED() @Post('redeem') @HttpCode(200)
  @ApiOperation({ summary: 'Redeem a scanned kxhp1 token: 200 with ONLY the granted demographics, or 202 PENDING_PATIENT_APPROVAL when this provider has no grant yet' }) @ApiOkResponse(OBJ)
  async redeem(@Req() req: PassportPartnerReq, @Body() b: PassportRedeemBody, @Res({ passthrough: true }) res: Res) {
    const a = await this.auth.authenticate(req);
    const r = await this.svc.redeem(a, b);
    res.status(r.http);
    return r.body;
  }

  @Public() @SIGNED() @Get('approvals/:id')
  @ApiOperation({ summary: 'Poll a pending request: 202 while waiting; 200 GRANTED with the data once (after approval), DENIED, EXPIRED or REVOKED' }) @ApiOkResponse(OBJ)
  async poll(@Req() req: PassportPartnerReq, @Param('id') id: string, @Res({ passthrough: true }) res: Res) {
    const a = await this.auth.authenticate(req);
    const r = await this.svc.poll(a, id);
    res.status(r.http);
    return r.body;
  }
}
