import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, Matches, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { Public } from '../../common/auth';
import { ApiError, badRequest } from '../../common/errors';
import { ProductKeyGuard } from '../../control-plane/control-plane-public';
import { PayService } from '../pay.service';
import { PayControlPlaneService } from './pay-control-plane.service';
import { PayOrchestratorService } from './pay-orchestrator.service';
import { merchantChoice, selectMerchant } from './control-plane';
import { CURRENCY_DIGITS, METHOD_FAMILIES, WALLET_BRANDS, type Merchant, type MethodFamily, type WalletBrand } from './types';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const ID = /^[A-Za-z0-9_.:-]{1,120}$/;
class PayMerchantRef { @IsOptional() @IsString() @Matches(/^[a-z][a-z0-9-]{1,40}$/) product?: string; @IsString() @Matches(ID) orgId!: string; @IsOptional() @IsString() @Matches(ID) merchantId?: string; @IsOptional() @IsString() @Matches(ID) branchId?: string }
class PaySubject { @IsString() @Matches(/^[A-Za-z_]{2,40}$/) type!: string; @IsString() @Matches(ID) id!: string; /** W473 (R074): the billing period of a renewal (for example 2027-01). With it, one payment exists per subject and period whatever the Idempotency-Key. */ @IsOptional() @IsString() @Matches(/^[A-Za-z0-9_.:-]{1,40}$/) period?: string }
class PayAmount { @IsInt() @Min(1) @Max(2_147_483_647) amountMinor!: number; @IsString() @Matches(/^[A-Z]{3}$/) currency!: string }
class PayCreateIntentBody {
  @ValidateNested() @Type(() => PayMerchantRef) merchantRef!: PayMerchantRef;
  @ValidateNested() @Type(() => PaySubject) subject!: PaySubject;
  @ValidateNested() @Type(() => PayAmount) amount!: PayAmount;
  @IsOptional() @IsIn(['AUTO', 'MANUAL']) captureMode?: 'AUTO' | 'MANUAL';
  @IsOptional() @IsIn(METHOD_FAMILIES) method?: MethodFamily;
  /** G12: a wallet brand (apple_pay, google_pay, vodafone_cash, ...) with method wallet. */
  @IsOptional() @IsIn(WALLET_BRANDS) brand?: WalletBrand;
  @IsOptional() @IsString() @Matches(/^[A-Z]{2}$/) country?: string;
  @IsOptional() @IsIn(['web', 'ios', 'android', 'pos']) channel?: 'web' | 'ios' | 'android' | 'pos';
  @IsOptional() @IsString() @MaxLength(500) returnUrl?: string;
  /** The product's own references. Threat 6: never sent to a payment provider (the provider-bound allow-list has no field for it); keep clinical data out of it anyway. */
  @IsOptional() @IsObject() metadata?: Record<string, string>;
}
class PayConfirmBody { @IsString() @Matches(ID) orgId!: string; @IsIn(METHOD_FAMILIES) method!: MethodFamily; @IsOptional() @IsIn(WALLET_BRANDS) brand?: WalletBrand; @IsOptional() @IsIn(['web', 'ios', 'android', 'pos']) channel?: 'web' | 'ios' | 'android' | 'pos'; @IsOptional() @IsString() @Matches(/^[A-Z]{2}$/) country?: string }
class PayOrgBody { @IsString() @Matches(ID) orgId!: string; @IsOptional() @IsInt() @Min(1) amountMinor?: number }
class PayRefundBody { @IsString() @Matches(ID) orgId!: string; @IsOptional() @IsInt() @Min(1) @Max(2_147_483_647) amountMinor?: number; @IsString() @MinLength(3) @MaxLength(200) reason!: string }

/** The payer, by the per-provider Passport pseudonym the product already holds (never a person's identity). Absent = the organisation's own saved methods. */
class PayCustomer { @IsOptional() @IsString() @Matches(/^kxpr_[A-Za-z0-9_-]{8,64}$/) kiorlyPatientRef?: string; /** SaaS billing (model C): the organisation billed by this merchant. */ @IsOptional() @IsString() @Matches(ID) orgRef?: string }
class PayTokenChargeBody { @IsString() @Matches(ID) orgId!: string; @IsOptional() @ValidateNested() @Type(() => PayCustomer) customer?: PayCustomer; @ValidateNested() @Type(() => PayAmount) amount!: PayAmount; @IsIn(['CIT', 'MIT']) initiator!: 'CIT' | 'MIT'; @ValidateNested() @Type(() => PaySubject) subject!: PaySubject }
class PayTokenRevokeBody { @IsString() @Matches(ID) orgId!: string; @IsOptional() @ValidateNested() @Type(() => PayCustomer) customer?: PayCustomer }
class PayLinkPayer { @IsString() @MinLength(1) @MaxLength(200) sub!: string }
class PayProductLinkBody {
  @ValidateNested() @Type(() => PayMerchantRef) merchantRef!: PayMerchantRef;
  @ValidateNested() @Type(() => PaySubject) subject!: PaySubject;
  @ValidateNested() @Type(() => PayAmount) amount!: PayAmount;
  @IsOptional() @IsIn(METHOD_FAMILIES) method?: MethodFamily;
  @IsOptional() @IsInt() @Min(300) @Max(2_592_000) expiresInSec?: number;
  /** Alias of expiresInSec (pay-contract 1.2.0 client name). */
  @IsOptional() @IsInt() @Min(300) @Max(2_592_000) ttlSeconds?: number;
  /** The payer (Passport subject): the payment belongs to them from the insert and is never overwritten. Callers that bind a payer put a stable hash of it in the Idempotency-Key. */
  @IsOptional() @ValidateNested() @Type(() => PayLinkPayer) payer?: PayLinkPayer;
  /** Refuse while another open payment exists for the same subject (409 LINK_PAYER_CONFLICT or LINK_SUBJECT_BUSY). */
  @IsOptional() @IsBoolean() exclusive?: boolean;
}
class PayProductLinkCancelBody { @IsString() @Matches(ID) orgId!: string }
const KEY = /^[A-Za-z0-9_.:-]{8,120}$/;
function idemKey(h: string | undefined): string { if (!h || !KEY.test(h)) throw badRequest('IDEMPOTENCY_KEY_REQUIRED', 'Idempotency-Key header (8-120 characters) is required on every POST'); return h; }

/**
 * Unified product payment API (WS2, mandate section 32; shape agreed with WS1 on 3 Dec 2026, OpenAPI in kiorly-contracts `kiorly-pay.v1`). Signed with the product-key HMAC
 * (X-Kiorly-Product-Key, signControlPlaneRequest). Products never name a provider: they send a merchant reference, an amount and a method family; Kiorly Pay routes.
 * A product sees only payments it created for the organisation it names. Flag KX_PAY_ORCHESTRATION (default off): every route answers 404 FEATURE_DISABLED while it is off.
 */
@ApiTags('kiorly-pay')
@Public() @UseGuards(ProductKeyGuard)
@Controller('kiorly-pay/v1')
export class PayProductApiController {
  constructor(private readonly orch: PayOrchestratorService, private readonly cp: PayControlPlaneService, private readonly pay: PayService) {}

  private present(p: Awaited<ReturnType<PayOrchestratorService['get']>> | Parameters<typeof PayOrchestratorService.stateOf>[0] & Record<string, any>) {
    const x = p as Record<string, any>;
    return {
      id: x.id, status: PayOrchestratorService.stateOf(x as never), amount: { amountMinor: x.amountMinor, currency: x.currency }, refundedMinor: x.refundedMinor,
      merchant: x.merchantId ? { merchantId: x.merchantId, operatingModel: x.operatingModel ?? null } : null,
      captureMode: x.captureMode, method: x.method, nextAction: PayOrchestratorService.nextAction(x as never), subject: x.productRef, ...(x.subjectPeriod ? { subjectPeriod: x.subjectPeriod } : {}), createdAt: x.createdAt,
      ...(Array.isArray(x.attempts) ? { attempts: x.attempts.map((a: any) => ({ seq: a.seq, operation: a.operation, state: a.state, failureClass: a.failureClass })) } : {}),
    };
  }
  private on() { if (process.env.KX_PAY_ORCHESTRATION !== 'true') throw new ApiError(404, 'FEATURE_DISABLED', 'Kiorly Pay orchestration is not enabled'); }

  @ApiOkResponse(OBJ)
  @Get('methods') @ApiOperation({ summary: 'Method families available for a payment context (capability registry: every eligibility layer holds); no provider names unless branding is required' })
  async methods(@Req() req: { product: string }, @Query('orgId') orgId: string, @Query('country') country: string, @Query('currency') currency: string, @Query('amountMinor') amount: string, @Query('merchantId') merchantId?: string) {
    this.on();
    if (!orgId || !/^[A-Z]{2}$/.test(country ?? '') || !(currency in CURRENCY_DIGITS) || !/^\d{1,10}$/.test(amount ?? '')) throw badRequest('INVALID_QUERY', 'orgId, country, currency and amountMinor are required');
    const { doc } = await this.cp.inForce();
    // merchant choice (gap: 422 MERCHANT_AMBIGUOUS): every ACTIVE merchant of this organisation and product with its own methods, and the one the control plane's rule selects (if any)
    const sel = selectMerchant(doc, { product: req.product, tenantRef: orgId, country, merchantId });
    const env = process.env.KX_PAY_ENVIRONMENT === 'LIVE' || process.env.KX_PAY_ENVIRONMENT === 'SANDBOX' ? process.env.KX_PAY_ENVIRONMENT : 'SIMULATED';
    const methodsOf = (m: Merchant) => this.cp.methods({ product: req.product, tenantRef: orgId, merchantId: m.id, country, currency, amountMinor: Number(amount), environment: env as never, bucketKey: 'methods' }, new Set(m.accounts.filter((a) => a.status === 'ACTIVE').map((a) => a.providerAccountId)));
    const own = (m: Merchant) => m.tenantRef === orgId && m.product === req.product && m.status === 'ACTIVE';
    if ('none' in sel) return { methods: [], merchant: null, choiceRequired: false, merchants: [] };
    const merchants = await Promise.all(sel.candidates.filter(own).map(async (m) => ({ ...merchantChoice(m), methods: await methodsOf(m) })));
    if ('choiceRequired' in sel) return { methods: [], merchant: null, choiceRequired: true, merchants };
    if (!own(sel.merchant)) return { methods: [], merchant: null, choiceRequired: false, merchants: [] }; // another organisation's merchant: nothing (tenant isolation)
    return { methods: await methodsOf(sel.merchant), merchant: { ...merchantChoice(sel.merchant), selectedBy: sel.selectedBy }, choiceRequired: false, merchants };
  }

  @ApiOkResponse(OBJ)
  @Post('payment-intents') @HttpCode(201) @ApiOperation({ summary: 'Create a payment intent (idempotent on Idempotency-Key); with `method` it is confirmed at once' })
  async create(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Body() b: PayCreateIntentBody) {
    this.on();
    if (b.merchantRef.product && b.merchantRef.product !== req.product) throw new ApiError(403, 'MERCHANT_SCOPE', 'merchantRef.product must be the product that signed the request');
    const p = await this.orch.create({ product: req.product, tenantRef: b.merchantRef.orgId, merchantId: b.merchantRef.merchantId, subject: b.subject, amountMinor: b.amount.amountMinor, currency: b.amount.currency, country: b.country, captureMode: b.captureMode, method: b.method, brand: b.brand, returnUrl: b.returnUrl, channel: b.channel, idempotencyKey: idemKey(key), requestHash: PayOrchestratorService.requestHash(b) });
    return this.present(await this.orch.get(p.id, { tenantRef: b.merchantRef.orgId, product: req.product }));
  }

  @ApiOkResponse(OBJ)
  @Get('payment-intents/:id') async get(@Req() req: { product: string }, @Param('id') id: string, @Query('orgId') orgId: string) { this.on(); return this.present(await this.orch.get(id, { tenantRef: orgId, product: req.product })); }

  @ApiOkResponse(OBJ)
  @Post('payment-intents/:id/confirm') @HttpCode(200)
  async confirm(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Param('id') id: string, @Body() b: PayConfirmBody) {
    this.on(); idemKey(key);
    await this.orch.confirm(id, { method: b.method, brand: b.brand, channel: b.channel, country: b.country, tenantRef: b.orgId, product: req.product });
    return this.present(await this.orch.get(id, { tenantRef: b.orgId, product: req.product }));
  }

  @ApiOkResponse(OBJ)
  @Post('payment-intents/:id/capture') @HttpCode(200) @ApiOperation({ summary: 'Capture an authorised payment with its own provider account (G9: the booking confirmation calls this)' })
  async capture(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Param('id') id: string, @Body() b: PayOrgBody) {
    this.on(); idemKey(key);
    return this.present(await this.orch.capture(id, { tenantRef: b.orgId, product: req.product }, `product:${req.product}`, b.amountMinor));
  }

  @ApiOkResponse(OBJ)
  @Post('payment-intents/:id/cancel') @HttpCode(200)
  async cancel(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Param('id') id: string, @Body() b: PayOrgBody) {
    this.on(); idemKey(key);
    return this.present(await this.orch.cancel(id, { tenantRef: b.orgId, product: req.product }, `product:${req.product}`));
  }

  @ApiOkResponse(OBJ)
  @Post('payment-intents/:id/refunds') @HttpCode(201) @ApiOperation({ summary: 'Refund (full or partial, cumulative never above the captured amount); always with the original provider account; idempotent on Idempotency-Key' })
  async refund(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Param('id') id: string, @Body() b: PayRefundBody) {
    this.on();
    const p = await this.orch.get(id, { tenantRef: b.orgId, product: req.product });
    const r = await this.pay.refund(p.id, { reason: b.reason, amountMinor: b.amountMinor, idempotencyKey: `${req.product}:${b.orgId}:${idemKey(key)}` });
    return { id: r.id, paymentId: r.paymentId, amountMinor: r.amountMinor, status: r.status };
  }

  @ApiOkResponse(OBJ)
  @Get('refunds/:id') async getRefund(@Req() req: { product: string }, @Param('id') id: string, @Query('orgId') orgId: string) {
    this.on();
    const r = await this.pay.refundForProduct(id);
    if (!r || !r.payment.product || r.payment.clinicId !== orgId || r.payment.product !== req.product) throw new ApiError(404, 'REFUND_NOT_FOUND', 'Unknown refund');
    return { id: r.id, paymentId: r.paymentId, amountMinor: r.amountMinor, status: r.status, settledAt: r.settledAt };
  }
  // ───────────── saved methods (G4; owner = Passport subject) ─────────────
  @ApiOkResponse(OBJ) @Get('saved-methods') @ApiOperation({ summary: 'Saved methods of a payer (by Passport pseudonym kiorlyPatientRef, active Passport grant required) or of the organisation (no kiorlyPatientRef); brand, last4, expiry only' })
  async savedMethods(@Req() req: { product: string }, @Query('orgId') orgId: string, @Query('kiorlyPatientRef') ref?: string, @Query('payerOrgRef') payerOrg?: string) {
    this.on(); if (!orgId || (ref !== undefined && !/^kxpr_[A-Za-z0-9_-]{8,64}$/.test(ref)) || (payerOrg !== undefined && !/^[A-Za-z0-9_.:-]{1,120}$/.test(payerOrg))) throw badRequest('INVALID_QUERY', 'orgId is required; kiorlyPatientRef is a Passport pseudonym (kxpr_...); payerOrgRef is an organisation id');
    return { savedMethods: await this.orch.listTokens({ product: req.product, tenantRef: orgId }, ref ? { kiorlyPatientRef: ref } : payerOrg ? { orgRef: payerOrg } : undefined) };
  }

  @ApiOkResponse(OBJ) @Post('saved-methods/:id/revoke') @HttpCode(200)
  async revoke(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Param('id') id: string, @Body() b: PayTokenRevokeBody) { this.on(); idemKey(key); return this.orch.revokeToken(id, { product: req.product, tenantRef: b.orgId }, b.customer, `product:${req.product}`); }

  @ApiOkResponse(OBJ) @Post('saved-methods/:id/charges') @HttpCode(201) @ApiOperation({ summary: 'Charge a saved method (CIT, or MIT with recorded consent); the token stays with its provider account, never failed over' })
  async chargeToken(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Param('id') id: string, @Body() b: PayTokenChargeBody) {
    this.on();
    const p = await this.orch.chargeSavedMethod({ product: req.product, tenantRef: b.orgId, tokenId: id, customer: b.customer, amountMinor: b.amount.amountMinor, currency: b.amount.currency, initiator: b.initiator, idempotencyKey: idemKey(key), subject: b.subject });
    return this.present(await this.orch.get(p.id, { tenantRef: b.orgId, product: req.product }));
  }

  // ───────────── payment links (the existing /pay/links route stays for compatibility) ─────────────
  @ApiOkResponse(OBJ) @Post('payment-links') @HttpCode(201) @ApiOperation({ summary: 'Issue a signed, expiring, amount-locked, single-use payment link (and its QR); the payer pays it as an orchestrated payment. Idempotent on Idempotency-Key' })
  async createLink(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Body() b: PayProductLinkBody): Promise<any> {
    this.on();
    if (b.merchantRef.product && b.merchantRef.product !== req.product) throw new ApiError(403, 'MERCHANT_SCOPE', 'merchantRef.product must be the product that signed the request');
    return this.orch.createPaymentLink({ product: req.product, tenantRef: b.merchantRef.orgId, merchantId: b.merchantRef.merchantId, subject: b.subject, amountMinor: b.amount.amountMinor, currency: b.amount.currency, method: b.method, ttlSec: b.expiresInSec ?? b.ttlSeconds, idempotencyKey: idemKey(key), payer: b.payer, exclusive: b.exclusive });
  }
  @ApiOkResponse(OBJ) @Get('payment-links/:id') async getLink(@Req() req: { product: string }, @Param('id') id: string, @Query('orgId') orgId: string) { this.on(); return this.orch.linkView(id, { tenantRef: orgId, product: req.product }); }
  @ApiOkResponse(OBJ) @Post('payment-links/:id/cancel') @HttpCode(200)
  async cancelLink(@Req() req: { product: string }, @Headers('idempotency-key') key: string | undefined, @Param('id') id: string, @Body() b: PayProductLinkCancelBody) { this.on(); idemKey(key); return this.orch.cancelPaymentLink(id, { tenantRef: b.orgId, product: req.product }); }
}
