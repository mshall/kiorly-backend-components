import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsArray, IsDateString, IsObject, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { AuthUser, CurrentUser, Roles, StepUp, SuperAdminOnly } from '../../common/auth';
import { badRequest, notFound } from '../../common/errors';
import { validateControlPlane } from './control-plane';
import { route } from './routing';
import { paySecretResolver } from '../pay-secrets';
import { PAY_CONTROL_ROLES } from './pay-control-center.controller';
import { PrismaService } from '../../prisma/prisma.service';
import { registeredAdapters } from './adapter-registry';
import { PayControlPlaneService } from './pay-control-plane.service';
import { PayOrchestratorService } from './pay-orchestrator.service';
import type { PayControlPlaneDoc, PaymentContext } from './types';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
class PayDocBody { @IsObject() doc!: PayControlPlaneDoc; @IsOptional() @IsArray() contexts?: PaymentContext[] }
class PayProposeBody { @IsObject() doc!: PayControlPlaneDoc; @IsString() @MinLength(10) @MaxLength(500) reason!: string; @IsOptional() @IsDateString() effectiveFrom?: string; @IsOptional() @IsString() @MaxLength(80) ticket?: string }
class PaySimulateBody { @IsArray() contexts!: PaymentContext[]; @IsOptional() @IsObject() doc?: PayControlPlaneDoc }
class PayKillBody { @IsString() @MinLength(3) @MaxLength(90) target!: string; @IsString() @MinLength(10) @MaxLength(300) reason!: string }

/** Kiorly Pay control plane for the ops console (WS6 builds the pages): configuration in force (secret reference NAMES only, never values), dry run, maker-checker proposal and approval, kill switches, routing decisions, unknown outcomes, retirement checks. */
@ApiTags('ops')
@Roles(...PAY_CONTROL_ROLES.read) // reads: super admin, ops admin, finance (WS6 role matrix); writes are narrowed per route
@Controller('admin/payments/control-plane')
export class PayControlPlaneController {
  constructor(private readonly cp: PayControlPlaneService, private readonly orch: PayOrchestratorService, private readonly prisma: PrismaService) {}

  @ApiOkResponse(OBJ) @Get() @ApiOperation({ summary: 'The payment configuration in force, its version and source (ACTIVE, PROPOSED_DEFAULT or LAST_KNOWN_GOOD), deployed adapters and active kill switches' })
  async inForce() { const r = await this.cp.inForce(); return { ...r, adapters: registeredAdapters(), killSwitches: await this.prisma.payKillSwitch.findMany({ where: { liftedAt: null } }) }; }

  @ApiOkResponse(OBJ) @Post('dry-run') @HttpCode(200) @ApiOperation({ summary: 'Validate a proposed document against the one in force: schema, lifecycle transitions, retirement obligations, and a routing simulation of recent payments. Writes nothing' })
  dryRun(@Body() b: PayDocBody) { return this.cp.dryRun(b.doc, b.contexts); }

  @ApiOkResponse(OBJ) @SuperAdminOnly() @StepUp() @Post('proposals') @HttpCode(201) @ApiOperation({ summary: 'Maker: propose a new version (validated, then submitted for a second super admin)' })
  propose(@CurrentUser() u: AuthUser, @Body() b: PayProposeBody) { return this.cp.propose({ sub: u.sub, roles: u.roles }, b.doc, { reason: b.reason, effectiveFrom: b.effectiveFrom ? new Date(b.effectiveFrom) : null, ticket: b.ticket }); }

  @ApiOkResponse(OBJ) @SuperAdminOnly() @StepUp() @Post('proposals/:versionId/approve') @HttpCode(200) @ApiOperation({ summary: 'Checker: approve (another super admin than the author; re-checked against the configuration in force now)' })
  approve(@CurrentUser() u: AuthUser, @Param('versionId') id: string) { return this.cp.approve({ sub: u.sub, roles: u.roles }, id); }

  @ApiOkResponse(OBJ) @Post('simulate') @HttpCode(200) @ApiOperation({ summary: 'Where would these payments go and why: the pure router over the configuration in force (or the given document), with kill switches; every candidate with its reasons. Writes nothing' })
  async simulate(@Body() b: PaySimulateBody) {
    const cur = await this.cp.inForce(); const doc = b.doc ?? cur.doc;
    if (b.doc) { const errors = validateControlPlane(b.doc); if (errors.length) throw badRequest('PAY_CONTROL_PLANE_INVALID', 'The document does not validate', { errors }); }
    const suspended = await this.cp.suspendedTargets();
    return { configVersion: b.doc ? null : cur.version, decisions: (b.contexts ?? []).slice(0, 200).map((ctx) => {
      const m = ctx.merchantId ? doc.merchants.find((x) => x.id === ctx.merchantId) : doc.merchants.find((x) => x.tenantRef === ctx.tenantRef && x.product === ctx.product);
      return route({ doc, ctx: { ...ctx, bucketKey: ctx.bucketKey ?? 'simulation' }, configVersion: b.doc ? 0 : cur.version, suspended, merchantAccountIds: m ? new Set(m.accounts.filter((a) => a.status === 'ACTIVE').map((a) => a.providerAccountId)) : null });
    }) };
  }
  @ApiOkResponse(OBJ) @Get('accounts/:id/retirement') retirement(@Param('id') id: string) { return this.cp.retirementBlockers(id); }
  @ApiOkResponse(OBJ) @Get('accounts/:id/credentials') @ApiOperation({ summary: 'Credential status of a provider account: per secret reference its name, reference, store and state (SET, MISSING, EXPIRED, REFUSED, NO_STORE, ERROR, INVALID). Never a value' })
  async credentials(@Param('id') id: string) {
    const { doc } = await this.cp.inForce();
    const a = doc.providerAccounts.find((x) => x.id === id); if (!a) throw notFound('PROVIDER_ACCOUNT_UNKNOWN', 'Unknown provider account');
    const r = paySecretResolver(); const checkedAt = new Date().toISOString();
    return { providerAccountId: id, checkedAt, credentials: await Promise.all(Object.entries(a.secretRefs).map(async ([name, ref]) => { const d = await r.describe(ref); return { name, ref, store: d.store, state: d.state, resolved: d.state === 'SET', refreshedAt: checkedAt, ...(d.versionId ? { versionId: d.versionId } : {}) }; })) };
  }

  @ApiOkResponse(OBJ) @Roles(...PAY_CONTROL_ROLES.killSwitch) @StepUp() @Post('kill-switches') @HttpCode(201) @ApiOperation({ summary: 'Emergency stop of new payments for a provider account or provider:<id> (one person; fresh MFA; follow-ups such as refunds and webhooks continue)' })
  killOn(@CurrentUser() u: AuthUser, @Body() b: PayKillBody) { return this.cp.killSwitchOn(u.sub, b.target, b.reason); }
  @ApiOkResponse(OBJ) @Roles(...PAY_CONTROL_ROLES.killSwitch) @Post('kill-switches/:id/request-lift') @HttpCode(200) requestLift(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.cp.killSwitchRequestLift(u.sub, id); }
  @ApiOkResponse(OBJ) @Roles(...PAY_CONTROL_ROLES.killSwitch) @StepUp() @Post('kill-switches/:id/lift') @HttpCode(200) @ApiOperation({ summary: 'Lift a stop: a second person, not the one who requested the lift' }) lift(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.cp.killSwitchLift(u.sub, id); }

  @ApiOkResponse(OBJ) @Get('decisions') decisions(@Query('paymentId') paymentId?: string) { return this.prisma.payRoutingDecision.findMany({ where: paymentId ? { paymentId } : {}, orderBy: { createdAt: 'desc' }, take: 100 }); }
  @ApiOkResponse(OBJ) @Get('attempts') attempts(@Query('state') state?: string) { return this.prisma.paymentAttempt.findMany({ where: state ? { state } : {}, orderBy: { startedAt: 'desc' }, take: 200 }); }
  @ApiOkResponse(OBJ) @Roles(...PAY_CONTROL_ROLES.killSwitch) @Post('resolve-unknown') @HttpCode(200) @ApiOperation({ summary: 'Ask the ORIGINAL provider about every UNKNOWN attempt now' }) resolve() { return this.orch.resolveUnknown(); }
}

