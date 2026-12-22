import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsDateString, IsIn, IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength, ValidateNested } from 'class-validator';
import { AuthUser, CurrentUser, OpsOnly, StepUp } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { FeeStatementDto, HeldDepositDto, ImportResultDto, PaymentsDashboardDto, PayoutRunDto, ReconciliationRunDto, RefundDto, ReviewDecisionDto } from './pay.dto';
import { PayService } from './pay.service';

class PaymentReviewBody { @IsString() reason!: string }
class SettlementLine {
  @IsString() @MaxLength(60) psp!: string;
  @IsString() @MaxLength(200) pspRef!: string;
  @IsIn(['CAPTURE', 'REFUND']) kind!: 'CAPTURE' | 'REFUND';
  @IsInt() @Min(0) @Max(2_147_483_647) amountMinor!: number;
  @IsOptional() @IsInt() @Min(0) @Max(2_147_483_647) feeMinor?: number;
  @IsDateString() date!: string;
}
class ImportBody {
  @IsArray() @ArrayMaxSize(20_000) @ValidateNested({ each: true }) @Type(() => SettlementLine) lines!: SettlementLine[];
}
class RefundBody { @IsString() paymentId!: string; @IsString() @MinLength(3) @MaxLength(300) reason!: string; @IsOptional() @IsInt() @Min(1) @Max(2_147_483_647) amountMinor?: number }

/**
 * The money operations of the ops console that execute against payment rows: they run in the service that owns those rows (the provider in the two-service topology), under the same
 * guards as before (ops-only, fresh MFA step-up on the refund), the same body and answer, the same audit row and the same idempotency key. Moved out of OpsController without a change in behaviour.
 */
@ApiTags('ops')
@OpsOnly()
@Controller('admin')
export class PayMoneyOpsController {
  constructor(private readonly pay: PayService, private readonly prisma: PrismaService) {}

  @ApiOkResponse({ type: RefundDto })
  @StepUp() @Post('payments/refund') @HttpCode(200) @ApiOperation({ summary: 'KXM-OP-04 ops refund (fresh MFA step-up; Gate D still blocks live PSP)' })
  async refund(@CurrentUser() u: AuthUser, @Body() b: RefundBody) {
    await this.prisma.auditLog.create({ data: { actor: u.sub, action: 'pay.ops_refund', resource: 'PaymentIntent', resourceId: b.paymentId, metadata: { reason: b.reason, amountMinor: b.amountMinor } } });
    return this.pay.refund(b.paymentId, { reason: `OPS:${b.reason}`, amountMinor: b.amountMinor, idempotencyKey: `ops-refund:${b.paymentId}:${b.amountMinor ?? 'full'}:${b.reason}` });
  }

  @ApiOkResponse({ type: PaymentsDashboardDto })
  @Get('payments/dashboard') @ApiOperation({ summary: 'KXM-OP-04 refunds, payouts, reconciliation dashboard' })
  payments() { return this.pay.dashboard(); }

  @ApiOkResponse({ type: HeldDepositDto, isArray: true })
  @Get('payments/held-for-review') @ApiOperation({ summary: 'KXMPAY07 deposits of unsafe-aborted home visits held for ops review (never auto-forfeited)' })
  heldForReview() { return this.pay.heldForReview(); }

  @ApiOkResponse({ type: ReviewDecisionDto })
  @StepUp() @Post('payments/:paymentId/review/release') @HttpCode(200) @ApiOperation({ summary: 'KXMPAY07 review decision: release the held deposit to the provider (reason required, audited; fresh MFA)' })
  reviewRelease(@CurrentUser() u: AuthUser, @Param('paymentId') id: string, @Body() b: PaymentReviewBody) { return this.pay.reviewRelease(id, u.sub, b.reason); }

  @ApiOkResponse({ type: ReviewDecisionDto })
  @StepUp() @Post('payments/:paymentId/review/refund') @HttpCode(200) @ApiOperation({ summary: 'KXMPAY07 review decision: refund the held deposit to the patient (reason required, audited; fresh MFA)' })
  reviewRefund(@CurrentUser() u: AuthUser, @Param('paymentId') id: string, @Body() b: PaymentReviewBody) { return this.pay.reviewRefund(id, u.sub, b.reason); }

  @ApiOkResponse({ type: ImportResultDto })
  @Post('reconciliation/psp/import') @HttpCode(200) importLines(@Body() b: ImportBody) { return this.pay.importSettlementLines(b.lines); }

  @ApiOkResponse({ type: FeeStatementDto })
  @Get('fee-statements') @ApiOperation({ summary: 'Kiorly\'s own marketplace fee statement per partner (pharmacy/lab take); VAT is a config line.' })
  async feeStatements(@Query('from') from?: string, @Query('to') to?: string) {
    const f = from ? new Date(from) : new Date(Date.now() - 30 * 86400_000);
    const t = to ? new Date(to) : new Date(Date.now() + 86400_000);
    return this.pay.feeStatement({ from: f, to: t });
  }

  @ApiOkResponse({ type: PayoutRunDto })
  @StepUp() @Post('payouts/run') @HttpCode(200) @ApiOperation({ summary: 'Run provider payouts (fresh MFA step-up)' })
  runPayouts() { return this.pay.runPayouts(); }

  @ApiOkResponse({ type: ReconciliationRunDto })
  @Post('reconciliation/psp/run') @HttpCode(200) reconcilePsp(@Query('date') date?: string) { return this.pay.reconcileDaily(date ? new Date(date) : new Date()); }
}
