import { Body, Controller, Get, HttpCode, Param, Post, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsString, MaxLength, MinLength } from 'class-validator';
import { AuthUser, CurrentUser, OpsOnly, Public, SuperAdminOnly } from '../common/auth';
import { ApiError } from '../common/errors';
import type { providers } from '@kiorly/engines';
type Mode = providers.Mode;
import { ProvidersService } from './providers.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
class FlipBody { @IsIn(['simulated', 'sandbox', 'live']) mode!: Mode; @IsString() @MinLength(8) @MaxLength(300) reason!: string }

/** Ops API of the provider adapter layer (PROVIDER-ADAPTERS). Every answer is ids, codes and states: no secret value, no PHI. Everything here is FIXTURE_TESTED, never verified against a real provider. */
@ApiTags('ops')
@Controller('admin/provider-adapters')
export class ProvidersController {
  constructor(private readonly svc: ProvidersService) {}

  @OpsOnly() @Get() @ApiOperation({ summary: 'PROVIDER-ADAPTERS: every provider family per environment: configured and effective mode, adapter, fidelity (FIXTURE_TESTED), health, last error, breaker state, flag; the bridged payments and messaging channels' }) @ApiOkResponse(OBJ)
  overview() { return this.svc.overview(); }

  @OpsOnly() @Post(':family/health') @HttpCode(200) @ApiOperation({ summary: 'Run the adapter health check now (no side effect at the vendor) and store the result' }) @ApiOkResponse(OBJ)
  health(@Param('family') family: string, @CurrentUser() u: AuthUser) { return this.svc.health(family, u.sub); }

  @SuperAdminOnly() @Post(':family/test') @HttpCode(200) @ApiOperation({ summary: 'Run the family probe through the full runtime in simulated or sandbox mode (refused in live mode); the answer says SIMULATED or SANDBOX, never live' }) @ApiOkResponse(OBJ)
  test(@Param('family') family: string, @CurrentUser() u: AuthUser) { return this.svc.test(family, u.sub); }

  @SuperAdminOnly() @Post(':family/flip') @HttpCode(200) @ApiOperation({ summary: 'Guarded, audited mode flip within what the per-environment document allows; OFF unless PROVIDERS_FLIP_ENABLED; in prod only the kill switch to simulated unless PROVIDERS_ALLOW_PROD_FLIP' }) @ApiOkResponse(OBJ)
  flip(@Param('family') family: string, @Body() b: FlipBody, @CurrentUser() u: AuthUser) { return this.svc.flip(family, b.mode, b.reason, u.sub); }

  /** Vendor webhooks of the new families. Signature, optional timestamp window and event-id replay protection are checked by the adapter and the service; 401 on a bad signature, 200 with replay:true for a replayed event. */
  @Public() @Post('webhooks/:family/:adapter') @HttpCode(200) @ApiOperation({ summary: 'Signed vendor webhook receiver (signature verified, replay protected, audited)' }) @ApiOkResponse(OBJ)
  webhook(@Param('family') family: string, @Param('adapter') adapter: string, @Req() req: { rawBody?: Buffer; headers: Record<string, unknown> }) {
    if (!req.rawBody) throw new ApiError(400, 'RAW_BODY_REQUIRED', 'raw body unavailable');
    return this.svc.receiveWebhook(family, adapter, req.rawBody.toString('utf8'), req.headers);
  }
}
