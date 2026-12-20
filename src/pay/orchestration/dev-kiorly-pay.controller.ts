import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsArray, IsIn, IsOptional, IsString, Matches, MaxLength } from 'class-validator';
import { Public } from '../../common/auth';
import { cfg } from '../../common/config';
import { badRequest, notFound } from '../../common/errors';
import { SyntheticPspAdapter, type SyntheticOutcome } from './adapter-registry';
import { PayControlPlaneService } from './pay-control-plane.service';
import { PayOrchestratorService, payEnvironment } from './pay-orchestrator.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const ID = /^[A-Za-z0-9_.:-]{1,120}$/;
const OUTCOMES: SyntheticOutcome[] = ['ok', 'timeout', 'reject', 'unavailable', 'bad_request'];
class DevSynthScriptBody { @IsString() @Matches(ID) providerAccountId!: string; @IsArray() @IsIn(OUTCOMES, { each: true }) outcomes!: SyntheticOutcome[]; @IsOptional() @IsIn([true, false]) auth?: boolean }
class DevSynthStateBody { @IsString() @Matches(ID) paymentId!: string; @IsIn(['PENDING', 'AUTHORIZED', 'CAPTURED', 'FAILED', 'VOIDED', 'UNKNOWN']) state!: 'PENDING' | 'AUTHORIZED' | 'CAPTURED' | 'FAILED' | 'VOIDED' | 'UNKNOWN'; @IsOptional() @IsString() @MaxLength(120) pspRef?: string }
class DevTokenBody { @IsString() @Matches(ID) ownerRef!: string; @IsString() @Matches(ID) merchantId!: string; @IsString() @Matches(ID) providerAccountId!: string; @IsString() @Matches(ID) providerTokenRef!: string; @IsOptional() @IsString() @MaxLength(120) mitConsentRef?: string; @IsOptional() @IsString() @Matches(/^\d{4}$/) last4?: string; @IsOptional() @IsString() @MaxLength(20) brand?: string }

/**
 * DEV ONLY (close-e2e cross-process harness): control of the SYNTHETIC provider and enrolment of an organisation saved method on a SIMULATED account. 404 unless payDevRoutesEnabled,
 * PAYMENT_MODE is not real, and Kiorly Pay runs in SIMULATED mode (the same gate as dev/payments, plus the environment). Never touches a sandbox or live account.
 */
@ApiTags('dev')
@Public()
@Controller('dev/payments')
export class DevKiorlyPayController {
  constructor(private readonly orch: PayOrchestratorService, private readonly cp: PayControlPlaneService) {}
  private guard() { if (!cfg().payDevRoutesEnabled || cfg().pspMode === 'real' || payEnvironment() !== 'SIMULATED') throw notFound('NOT_FOUND', 'Not found'); }

  @ApiOkResponse(OBJ) @Post('synthetic/script') @HttpCode(200) @ApiOperation({ summary: 'DEV: the next outcomes of a synthetic provider account (ok, timeout, reject, unavailable, bad_request); auth=true makes the next checkout a 3DS challenge' })
  script(@Body() b: DevSynthScriptBody) { this.guard(); SyntheticPspAdapter.script.set(b.providerAccountId, [...b.outcomes]); if (b.auth) SyntheticPspAdapter.authNext.add(b.providerAccountId); return { providerAccountId: b.providerAccountId, queued: b.outcomes.length }; }

  @ApiOkResponse(OBJ) @Post('synthetic/state') @HttpCode(200) @ApiOperation({ summary: 'DEV: what the synthetic provider reports for a payment on a status inquiry (resolves an UNKNOWN attempt)' })
  state(@Body() b: DevSynthStateBody) { this.guard(); const prev = SyntheticPspAdapter.state.get(b.paymentId); SyntheticPspAdapter.state.set(b.paymentId, { ...(prev ?? {}), state: b.state, ...(b.pspRef ? { pspRef: b.pspRef } : {}) }); return { paymentId: b.paymentId, state: b.state }; }

  @ApiOkResponse(OBJ) @Get('synthetic/calls') @ApiOperation({ summary: 'DEV: calls the synthetic provider received (operation, account, payment, amount), to prove no double charge' })
  calls(@Query('providerAccountId') acct?: string) { this.guard(); return { calls: SyntheticPspAdapter.calls.filter((c) => !acct || c.account === acct) }; }

  @ApiOkResponse(OBJ) @Post('synthetic/reset') @HttpCode(200) reset() { this.guard(); SyntheticPspAdapter.reset(); return { reset: true }; }

  @ApiOkResponse(OBJ) @Post('saved-methods') @HttpCode(201) @ApiOperation({ summary: 'DEV: enrol an ORGANISATION saved method (SaaS renewal tests) on a SIMULATED provider account, bound to a merchant, with optional MIT consent' })
  async token(@Body() b: DevTokenBody) {
    this.guard();
    const { doc } = await this.cp.inForce();
    const a = doc.providerAccounts.find((x) => x.id === b.providerAccountId);
    if (!a || a.environment !== 'SIMULATED') throw badRequest('SIMULATED_ACCOUNT_REQUIRED', 'Dev enrolment is for SIMULATED provider accounts only');
    if (!doc.merchants.some((m) => m.id === b.merchantId)) throw badRequest('MERCHANT_UNKNOWN', 'Unknown merchant');
    const t = await this.orch.registerToken({ ownerKind: 'ORGANISATION', ownerRef: b.ownerRef, merchantId: b.merchantId, providerAccountId: b.providerAccountId, providerTokenRef: b.providerTokenRef, mitConsentRef: b.mitConsentRef, last4: b.last4, brand: b.brand });
    return { id: t.id, ownerRef: t.ownerRef, merchantId: t.merchantId, mitAllowed: t.mitAllowed, status: t.status };
  }
}
