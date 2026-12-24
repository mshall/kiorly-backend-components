import { Body, Controller, Get, Header, Headers, HttpCode, Param, Post, Put, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiCreatedResponse, ApiHeader, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsDateString, IsIn, IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';
import type { Response } from 'express';
import { AuthUser, CurrentUser, OpsOnly, Public, StepUp, SuperAdminOnly } from '../common/auth';
import { flagConsoleOf, flagOwner, ownsFlagProduct } from '../auth/flag-owner-public';
import { badRequest, forbidden } from '../common/errors';
import { FLAG_CATALOGUE, KIORLY_OWN_FLAGS, KUXF_KILL_SWITCH_FLAGS } from './flag-catalogue';
import type { FlagScope } from './flag-catalogue';
import { LOCAL_HIERARCHY_SCOPES } from './flag-hierarchy';
import { FlagGuard } from './flag.guard';
import { FlagDefinitionSyncService } from './flag-definition-sync.service';
import { FlagsService } from './flags.service';
import { ProductKeyGuard } from './product-key.guard';
import { AdminFlagDto, FlagDefinitionDriftDto, GateBoardDto, GateRecordedDto, EffectiveFlagsDto, FlagAuditDto, FlagChangeRequestDto, FlagDefinitionDto, FlagSnapshotDto, RequestDecisionDto, PropagationDto, ProductRegistrationDto, ReleaseCohortDto, SetFlagResultDto, SweepResultDto, VersionDto } from './control-plane.dto';

class SetFlagBody {
  // D-37: the local hierarchy scopes are accepted by validation only; FlagsService still enforces the per-definition opt-in (`hierarchyScopes`).
  @IsIn(['GLOBAL', 'MARKET', 'ORG', 'COHORT', ...LOCAL_HIERARCHY_SCOPES]) scope!: FlagScope;
  @IsOptional() @IsString() scopeId?: string;
  @IsIn(['ON', 'OFF']) value!: 'ON' | 'OFF';
  @IsString() @MaxLength(500) reason!: string;
  @IsString() @MaxLength(100) ticket!: string;
  @IsOptional() @IsDateString() expiresAt?: string;
  @IsOptional() @IsDateString() startsAt?: string;
  @IsOptional() @IsBoolean() emergency?: boolean;
}
class GateBody {
  @IsString() gateId!: string;
  @IsString() approver!: string;
  @IsDateString() approvedOn!: string;
  /** Required unless approvalTicketId is given (internal approval ticket, see approvals.controller.ts). */
  @IsOptional() @IsUrl({ require_tld: false }) documentUrl?: string;
  @IsOptional() @IsString() approvalTicketId?: string;
}
class DefinitionBody {
  @IsString() key!: string;
  @IsIn(['kiorly-clinic', 'kiorly-nurse', 'kiorly', 'kiorly-account', 'kiorly-pharmacy', 'kiorly-lab', 'kiorly-dental', 'kiorly-radiology', 'kiorly-migration-hub', 'all']) product!: any;
  @IsIn(['MODULE', 'COMMERCIAL', 'INTEGRATION', 'AI', 'LAUNCH_LOCKED']) class!: any;
  @IsString({ each: true }) scopes!: any[];
  @IsOptional() @IsString({ each: true }) dependsOn?: string[];
  @IsString() description!: string;
  @IsOptional() @IsString() whenOff?: string;
  @IsOptional() @IsBoolean() moneyPath?: boolean;
}
class ReasonBody { @IsString() reason!: string; @IsOptional() @IsString() gateId?: string }
class GateAllBody {
  @IsString() approver!: string;
  @IsDateString() approvedOn!: string;
  @IsUrl({ require_tld: false }) documentUrl!: string;
}
class ProductBody {
  @IsOptional() @IsUrl({ require_tld: false }) webhookUrl?: string;
  @IsOptional() @IsBoolean() active?: boolean;
}

@ApiTags('control-plane')
@Controller()
export class ControlPlaneController {
  constructor(private readonly flags: FlagsService, private readonly defSync: FlagDefinitionSyncService) {}

  /** Console separation: platform_owner = all; marketplace_super ↔ marketplace flags; business_super ↔ business products. */
  private assertOwns(u: AuthUser, product: string): void {
    if (!ownsFlagProduct(u.roles, product)) {
      throw forbidden('FORBIDDEN_CONSOLE_SCOPE', `This flag belongs to the ${flagOwner(product)} console`, { owner: flagOwner(product), console: flagConsoleOf(u.roles) });
    }
  }
  private async assertOwnsKey(u: AuthUser, key: string): Promise<void> { this.assertOwns(u, await this.flags.productOf(key)); }
  private async assertOwnsRequest(u: AuthUser, id: string): Promise<void> { this.assertOwns(u, await this.flags.productOfRequest(id)); }

  // ── product-facing (HMAC) ──
  @ApiOkResponse({ type: FlagSnapshotDto })
  @Public() @UseGuards(ProductKeyGuard) @Get('control/v1/flags/snapshot')
  @ApiOperation({ summary: 'Signed flag snapshot per product (ETag, poll every 30 s)' })
  @ApiQuery({ name: 'product', required: true })
  @ApiHeader({ name: 'X-Kiorly-Product-Key', required: true })
  @ApiHeader({ name: 'If-None-Match', required: false })
  async snapshot(@Query('product') product: string, @Req() req: any, @Headers('if-none-match') inm: string | undefined, @Res({ passthrough: true }) res: Response) {
    if (!product) throw badRequest('PRODUCT_REQUIRED', 'product query param required');
    if (req.product !== product) throw forbidden('PRODUCT_KEY_MISMATCH', 'Key does not belong to that product');
    const snap = await this.flags.snapshot(product, { touch: true });
    res.setHeader('ETag', snap.etag);
    res.setHeader('Cache-Control', 'no-cache');
    if (inm && inm === snap.etag) {
      res.status(304);
      return;
    }
    return snap.body;
  }

  // ── Kiorly clients: effective flags for UI gating ──
  @ApiOkResponse({ type: EffectiveFlagsDto })
  @Public() @Get('flags/effective')
  @ApiOperation({ summary: 'Effective state of every Kiorly flag (for web/mobile to hide entry points)' })
  async effective(@Query('market') market = 'EG') {
    const out: Record<string, { enabled: boolean; reason: string; scope?: string }> = {};
    for (const f of FLAG_CATALOGUE.filter((x) => KIORLY_OWN_FLAGS.includes(x.key) || KUXF_KILL_SWITCH_FLAGS.includes(x.key))) {
      const r = await this.flags.evaluate(f.key, { market });
      out[f.key] = { enabled: r.effective, reason: r.reason, scope: r.scope };
    }
    return { market: market.toUpperCase(), version: await this.flags.currentVersion(), flags: out };
  }

  // ── super admin (KXM-OP-07..11) ──
  @ApiOkResponse({ type: AdminFlagDto, isArray: true })
  @OpsOnly() @Get('admin/flags')
  @ApiOperation({ summary: 'Every flag of every product with effective value, source, class, deps, last change (OP-07); filtered to the caller flag console' })
  async list(@CurrentUser() u: AuthUser, @Query('market') market?: string, @Query('product') product?: string) {
    const rows = await this.flags.listAdmin({ market, product });
    return rows.filter((r) => ownsFlagProduct(u.roles, r.product)).map((r) => ({ ...r, console: flagOwner(r.product) }));
  }

  @ApiOkResponse({ type: FlagDefinitionDriftDto })
  @SuperAdminOnly() @Get('admin/flags/definition-drift')
  @ApiOperation({ summary: 'Catalogue-to-database drift: keys in code with no definition row (not listable in the Control Center), rows that differ from the catalogue, and rows with no catalogue entry. drift = 0 when healthy. Read-only.' })
  definitionDrift() {
    return this.defSync.drift();
  }

  @ApiOkResponse({ type: ReleaseCohortDto, isArray: true })
  @OpsOnly() @Get('admin/organisations/release-cohorts')
  @ApiOperation({ summary: 'Read-only: organisations that carry a release cohort (G-COHORT); optional ?cohort= filter' })
  @ApiQuery({ name: 'cohort', required: false })
  releaseCohorts(@Query('cohort') cohort?: string) {
    return this.flags.listReleaseCohorts(cohort);
  }

  @ApiOkResponse({ type: SetFlagResultDto })

  @SuperAdminOnly() @StepUp() @Put('admin/flags/:key/values')
  @ApiOperation({ summary: 'Toggle OFF/ON at global/market/org scope; reason+ticket required; optional expiry/schedule; two-person rule for money-path (OP-08/10)' })
  async set(@CurrentUser() u: AuthUser, @Param('key') key: string, @Body() b: SetFlagBody) {
    await this.assertOwnsKey(u, key);
    return this.flags.setValue(u.sub, { key, scope: b.scope, scopeId: b.scopeId, value: b.value, reason: b.reason, ticket: b.ticket, expiresAt: b.expiresAt ? new Date(b.expiresAt) : null, startsAt: b.startsAt ? new Date(b.startsAt) : null, emergency: b.emergency });
  }

  @ApiOkResponse({ type: VersionDto })

  @SuperAdminOnly() @StepUp() @Put('admin/flags/:key/gate')
  @ApiOperation({ summary: 'Record launch gate evidence (OP-09). STOP flag: only a human may call this.' })
  async gate(@CurrentUser() u: AuthUser, @Param('key') key: string, @Body() b: GateBody) {
    await this.assertOwnsKey(u, key);
    return this.flags.recordGate(u.sub, key, { ...b, approvedOn: new Date(b.approvedOn) });
  }

  @ApiOkResponse({ type: GateBoardDto })

  @OpsOnly() @Get('admin/gates')
  @ApiOperation({ summary: 'Launch-gate board: every gate id (GHV1, GHV2, GPR1, GKN1, GKN2 ...), the flags it unlocks and the human-recorded evidence per flag' })
  async gates(@CurrentUser() u: AuthUser) {
    const board = await this.flags.gateBoard();
    return {
      ...board,
      gates: board.gates.map((g) => ({
        ...g,
        flags: g.flags.filter((f) => ownsFlagProduct(u.roles, f.product)),
      })).filter((g) => g.flags.length > 0),
    };
  }

  @ApiOkResponse({ type: GateRecordedDto })

  @SuperAdminOnly() @StepUp() @Put('admin/gates/:gateId')
  @ApiOperation({ summary: 'Record ONE gate for every launch-locked flag that lists it (e.g. GHV1 -> clinic.home_visits + kiorly.home_visits). STOP action: only a human calls this; one audited evidence row per flag.' })
  gateAll(@CurrentUser() u: AuthUser, @Param('gateId') gateId: string, @Body() b: GateAllBody) {
    return this.flags.recordGateForAll(u.sub, gateId, { ...b, approvedOn: new Date(b.approvedOn) }, (product) => ownsFlagProduct(u.roles, product));
  }

  @ApiOkResponse({ type: VersionDto })

  @SuperAdminOnly() @StepUp() @Post('admin/flags/:key/gate/revoke') @HttpCode(200)
  async revokeGate(@CurrentUser() u: AuthUser, @Param('key') key: string, @Body() b: ReasonBody) {
    await this.assertOwnsKey(u, key);
    return this.flags.revokeGate(u.sub, key, b.reason, b.gateId);
  }

  @ApiOkResponse({ type: FlagDefinitionDto })

  @SuperAdminOnly() @StepUp() @Post('admin/flags/definitions')
  @ApiOperation({ summary: 'Register a flag definition (e.g. market.<cc>.live). Safety controls are refused (ADR-025).' })
  define(@CurrentUser() u: AuthUser, @Body() b: DefinitionBody) {
    this.assertOwns(u, b.product);
    return this.flags.registerDefinition(u.sub, { ...b, dependsOn: b.dependsOn ?? [], whenOff: b.whenOff ?? '', launchLocked: b.class === 'LAUNCH_LOCKED' });
  }

  @ApiOkResponse({ type: FlagChangeRequestDto, isArray: true })

  @OpsOnly() @Get('admin/flags/requests')
  async requests(@CurrentUser() u: AuthUser, @Query('status') status?: string) {
    const owners = await this.flags.ownerMap();
    return (await this.flags.listRequests(status)).filter((r) => ownsFlagProduct(u.roles, owners.get(r.flagKey) ?? 'kiorly'));
  }
  @ApiOkResponse({ type: RequestDecisionDto })
  @SuperAdminOnly() @StepUp() @Post('admin/flags/requests/:id/approve') @HttpCode(200)
  async approve(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.assertOwnsRequest(u, id);
    return this.flags.approveRequest(u.sub, id);
  }
  @ApiOkResponse({ type: RequestDecisionDto })
  @SuperAdminOnly() @StepUp() @Post('admin/flags/requests/:id/reject') @HttpCode(200)
  async reject(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.assertOwnsRequest(u, id);
    return this.flags.rejectRequest(u.sub, id);
  }
  @ApiOkResponse({ type: RequestDecisionDto })
  @SuperAdminOnly() @StepUp() @Post('admin/flags/requests/:id/review') @HttpCode(200)
  async review(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    await this.assertOwnsRequest(u, id);
    return this.flags.reviewEmergency(u.sub, id);
  }
  @ApiOkResponse({ type: FlagChangeRequestDto, isArray: true })
  @OpsOnly() @Get('admin/flags/emergency-reviews/overdue')
  async overdue(@CurrentUser() u: AuthUser) {
    const owners = await this.flags.ownerMap();
    return (await this.flags.overdueEmergencyReviews()).filter((r) => ownsFlagProduct(u.roles, owners.get(r.flagKey) ?? 'kiorly'));
  }

  @ApiOkResponse({ type: FlagAuditDto, isArray: true })

  @OpsOnly() @Get('admin/flags/audit')
  @ApiOperation({ summary: 'Flag audit trail; ?format=csv exports (OP-11)' })
  async audit(@CurrentUser() u: AuthUser, @Query('flagKey') flagKey?: string, @Query('from') from?: string, @Query('to') to?: string, @Query('format') format?: string, @Res({ passthrough: true }) res?: Response) {
    const owners = await this.flags.ownerMap();
    const rows = (await this.flags.auditQuery({ flagKey, from: from ? new Date(from) : undefined, to: to ? new Date(to) : undefined }))
      .filter((r) => ownsFlagProduct(u.roles, owners.get(r.flagKey) ?? 'kiorly'));
    if (format === 'csv') {
      res!.setHeader('content-type', 'text/csv; charset=utf-8');
      res!.setHeader('content-disposition', 'attachment; filename="flag-audit.csv"');
      return this.flags.toCsv(rows as any);
    }
    return rows;
  }

  @ApiOkResponse({ type: PropagationDto })

  @OpsOnly() @Get('admin/flags/propagation')
  @ApiOperation({ summary: 'Snapshot version and age per product (OP-11)' })
  async propagation(@CurrentUser() u: AuthUser) {
    const p = await this.flags.propagation();
    return { ...p, products: p.products.filter((x) => ownsFlagProduct(u.roles, x.product)) };
  }

  @ApiOkResponse({ type: ProductRegistrationDto })

  @SuperAdminOnly() @StepUp() @Put('admin/flags/products/:product')
  async product(@CurrentUser() u: AuthUser, @Param('product') product: string, @Body() b: ProductBody) {
    this.assertOwns(u, product);
    const data: Record<string, unknown> = {};
    if (b.webhookUrl !== undefined) data.webhookUrl = b.webhookUrl;
    if (b.active !== undefined) data.active = b.active;
    return this.flags['prisma'].productRegistration.update({ where: { product }, data, select: { product: true, webhookUrl: true, active: true } });
  }

  @ApiOkResponse({ type: SweepResultDto })

  @SuperAdminOnly() @StepUp() @Post('admin/flags/sweep') @HttpCode(200)
  sweep() {
    return this.flags.sweep();
  }
}
