import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsString, Max, MaxLength, Min, MinLength } from 'class-validator';
import { AuthUser, CurrentUser, OpsOnly, StepUp } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { FeeStatementDto, PayoutRunDto, ReconciliationRunDto, RefundDto } from './pay.dto';
import { PayService } from './pay.service';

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
