import { Body, Controller, Get, HttpCode, Param, Post, Put, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { ApiError } from '../common/errors';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { CommsAdminService } from './comms-admin.service';
import { CommsService } from './comms.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const LIST = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } } as const;

/** ADR-101 step 7: hub templates and sender profiles (maker-checker), and the read-only ops view of communications. */
@ApiTags('ops')
@Controller('admin/comms')
export class CommsAdminController {
  constructor(private readonly svc: CommsAdminService, private readonly comms: CommsService) {}

  @Roles('ops_admin', 'super_admin') @Get('templates') @ApiOkResponse(LIST) @ApiOperation({ summary: 'ADR-101 hub template versions (DB); the built-in registry applies where no ACTIVE version exists' })
  templates(@Query('key') key?: string, @Query('status') status?: string) { return this.svc.listTemplates({ key, status }); }
  @Roles('super_admin') @Post('templates') @HttpCode(201) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Propose a template version (EN/AR, declared typed variables; PENDING until a different super admin approves)' })
  propose(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>) { return this.svc.proposeTemplate(u.sub, b ?? {}); }
  @Roles('super_admin') @Post('templates/:id/decision') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'APPROVE (the previous ACTIVE version retires) or REJECT (reason) a pending template version; two-person rule' })
  decide(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { decision?: string; note?: string }) { return this.svc.decideTemplate(u.sub, id, b?.decision, b?.note); }

  @Roles('ops_admin', 'super_admin') @Get('senders') @ApiOkResponse(LIST) @ApiOperation({ summary: 'Sender profiles per organisation' })
  senders(@Query('orgId') orgId?: string, @Query('status') status?: string) { return this.svc.listSenders({ orgId, status }); }
  @Roles('super_admin') @Post('senders') @HttpCode(201) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Propose a sender profile (e-mail display name, reply-to, SMS sender id; WhatsApp shared number); PENDING until approved' })
  proposeSender(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>) { return this.svc.proposeSender(u.sub, b ?? {}); }
  @Roles('super_admin') @Post('senders/:id/decision') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'APPROVE or REJECT a pending sender profile; two-person rule' })
  decideSender(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { decision?: string; note?: string }) { return this.svc.decideSender(u.sub, id, b?.decision, b?.note); }

  @Roles('ops_admin', 'super_admin') @Get('products') @ApiOkResponse(LIST) @ApiOperation({ summary: 'Per-product hub settings: callback and lookup URLs, secret REFERENCES (never values; presence flags only), bound organisations, IP allow-list' })
  products() { return this.svc.productConfigs(); }
  @Roles('super_admin') @Put('products/:product') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Set a product\'s callbackUrl, replyRouting (it serves {callbackUrl}/replies), callbackSecretRef, lookupBaseUrl, hubKeyId, hubKeySecretRef, orgIds or allowedIps (partial update; secret values refused; audited without values)' })
  setProduct(@CurrentUser() u: AuthUser, @Param('product') product: string, @Body() b: Record<string, unknown>) { return this.svc.setProductConfig(u.sub, product, b ?? {}); }

  @Roles('ops_admin', 'super_admin') @Get('communications') @ApiOkResponse(LIST) @ApiOperation({ summary: 'Communications: ids, codes, states and attempts only (no contact points, variables or text)' })
  communications(@Query('product') product?: string, @Query('orgId') orgId?: string, @Query('state') state?: string) { return this.svc.communications({ product, orgId, state }); }
  @Roles('ops_admin', 'super_admin') @Get('costs') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Cost per message (rate card of the channel document): accepted attempts by product, organisation, channel, purpose and provider, with units and cost; cost is absent where no rate applies (never invented)' })
  async costs(@Query('from') from: string, @Query('to') to: string, @Query('product') product?: string, @Query('orgId') orgId?: string) {
    const f = new Date(from), t = new Date(to);
    if (Number.isNaN(f.getTime()) || Number.isNaN(t.getTime()) || f >= t) throw new ApiError(400, 'VALIDATION_FAILED', 'from and to (ISO dates, from < to) required');
    const lines = await this.comms.usageLines({ product, orgId }, f, t, true);
    const totals = new Map<string, number>(); let unknown = 0;
    for (const l of lines as Array<{ messages: number; costMinor?: number; currency?: string }>) { if (l.costMinor !== undefined && l.currency) totals.set(l.currency, (totals.get(l.currency) ?? 0) + l.costMinor); else unknown += l.messages; }
    return { from: f.toISOString(), to: t.toISOString(), lines, totals: [...totals].map(([currency, costMinor]) => ({ currency, costMinor })), messagesWithoutRate: unknown };
  }
  @Roles('ops_admin', 'super_admin') @Get('audit/verify') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'E48: verify the hash chain over the communication audit records; names the first failing segment' })
  verifyAudit() { return this.svc.auditChain.verify(); }
  @Roles('super_admin') @Post('audit/seal') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'E48: seal communication audit records older than one minute now (also runs hourly)' })
  sealAudit(@CurrentUser() u: AuthUser) { return this.svc.auditChain.seal(u.sub); }
  @Roles('ops_admin', 'super_admin') @Get('shadow-parity') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Shadow mode (dryRun) report per purpose: would send vs suppressed by reason, for the cut-over decision' })
  parity(@Query('product') product: string, @Query('from') from: string, @Query('to') to: string) {
    const f = new Date(from), t = new Date(to);
    if (!product || Number.isNaN(f.getTime()) || Number.isNaN(t.getTime())) throw new ApiError(400, 'VALIDATION_FAILED', 'product, from and to required');
    return this.svc.shadowParity({ product, from: f, to: t });
  }
}
