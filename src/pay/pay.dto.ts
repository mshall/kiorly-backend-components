import { ApiProperty } from '@nestjs/swagger';

const OBJ = { type: 'object', additionalProperties: true } as const;

export class PayIntentDto {
  id!: string;
  @ApiProperty({ nullable: true, type: String }) bookingId!: string | null;
  amountMinor!: number;
  currency!: string;
  @ApiProperty({ enum: ['CREATED', 'CAPTURED', 'FAILED', 'REFUNDED', 'PARTIALLY_REFUNDED'] }) status!: string;
  @ApiProperty({ nullable: true, type: String }) checkoutUrl!: string | null;
  refundedMinor!: number;
}
export class PspWebhookAckDto { @ApiProperty({ description: 'CAPTURED | ALREADY_CAPTURED | FAILED_RECORDED | DUPLICATE | IGNORED' }) status!: string }
export class PayLinkDto {
  token!: string;
  clinicId!: string;
  amountMinor!: number;
  currency!: string;
  @ApiProperty({ enum: ['OPEN', 'PAID', 'EXPIRED'] }) status!: string;
  @ApiProperty({ format: 'date-time' }) expiresAt!: string;
}
export class PayLinkCheckoutDto {
  paymentId!: string;
  @ApiProperty({ nullable: true, type: String }) checkoutUrl!: string | null;
  status!: string;
}

export class RefundDto {
  id!: string;
  paymentId!: string;
  amountMinor!: number;
  reason!: string;
  @ApiProperty({ enum: ['REQUESTED', 'SETTLED', 'FAILED'] }) status!: string;
}
export class ReconciliationRunDto {
  id!: string;
  @ApiProperty({ enum: ['PSP_DAILY', 'BOOKING_NIGHTLY'] }) kind!: string;
  @ApiProperty({ enum: ['OK', 'DISCREPANCIES'] }) status!: string;
  @ApiProperty({ type: 'array', items: OBJ }) discrepancies!: Record<string, unknown>[];
  @ApiProperty({ ...OBJ, nullable: true }) stats!: Record<string, unknown> | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}

export class FeeStatementLineDto {
  @ApiProperty({ description: 'Ledger partner account owner, e.g. ph:<pharmacyId> or lab:<labId>' }) partner!: string;
  orders!: number;
  feeMinor!: number;
  vatBps!: number;
  vatMinor!: number;
  totalMinor!: number;
}
export class FeeStatementTotalsDto { feeMinor!: number; vatMinor!: number; totalMinor!: number }
export class FeeStatementDto {
  @ApiProperty({ format: 'date-time' }) from!: string;
  @ApiProperty({ format: 'date-time' }) to!: string;
  currency!: string;
  @ApiProperty({ description: 'VAT is a config line on Kiorly\'s own statements (FEE_STATEMENT_VAT_BPS, NEEDS_HUMAN). Never reported to any authority.' }) vatBps!: number;
  vatNote!: string;
  @ApiProperty({ type: [FeeStatementLineDto] }) lines!: FeeStatementLineDto[];
  @ApiProperty({ type: FeeStatementTotalsDto }) totals!: FeeStatementTotalsDto;
}
export class PayoutRunDto {
  period!: string;
  @ApiProperty({ type: 'array', items: OBJ }) payouts!: Record<string, unknown>[];
}

export class StatusTotalDto { @ApiProperty() status!: string; @ApiProperty({ description: 'rows in this status' }) _count!: number; @ApiProperty({ type: 'object', properties: { amountMinor: { type: 'number', nullable: true } } }) _sum!: { amountMinor: number | null } }
export class PayoutRowDto {
  @ApiProperty() id!: string; @ApiProperty() payoutRef!: string; @ApiProperty() clinicId!: string; @ApiProperty() amountMinor!: number; @ApiProperty() currency!: string;
  @ApiProperty({ enum: ['SENT', 'KIORLY_RECORDED'] }) status!: string; @ApiProperty() periodKey!: string; @ApiProperty({ type: [String] }) paymentRefs!: string[];
  @ApiProperty({ format: 'date-time' }) paidAt!: string; @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class ReconRunRowDto {
  @ApiProperty() id!: string; @ApiProperty({ enum: ['PSP_DAILY', 'BOOKING_NIGHTLY'] }) kind!: string; @ApiProperty({ enum: ['OK', 'DISCREPANCIES'] }) status!: string;
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true }, description: 'Per-item mismatch records (kind-specific)' }) discrepancies!: Record<string, unknown>[];
  @ApiProperty({ nullable: true, type: 'object', additionalProperties: { type: 'number' } }) stats!: Record<string, number> | null; @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class LedgerBalanceDto { @ApiProperty({ description: 'PSP_CLEARING, HELD:*, PAYABLE:*, REFUND_PAYABLE, PSP_FEES, MARKETPLACE_FEES' }) account!: string; @ApiProperty() debitMinor!: number; @ApiProperty() creditMinor!: number }
export class PaymentsDashboardDto {
  @ApiProperty({ type: [StatusTotalDto] }) intents!: StatusTotalDto[];
  @ApiProperty({ type: [StatusTotalDto] }) refunds!: StatusTotalDto[];
  @ApiProperty({ type: [PayoutRowDto] }) payouts!: PayoutRowDto[];
  @ApiProperty({ type: [ReconRunRowDto] }) reconciliationRuns!: ReconRunRowDto[];
  @ApiProperty({ type: [LedgerBalanceDto] }) balances!: LedgerBalanceDto[];
  @ApiProperty({ type: 'object', properties: { count: { type: 'number' }, amountMinor: { type: 'number' } }, description: 'KXMPAY07 deposits held for review' }) heldForReview!: { count: number; amountMinor: number };
}
export class HeldDepositDto {
  paymentId!: string;
  @ApiProperty({ nullable: true, type: String }) bookingId!: string | null;
  clinicId!: string; amountMinor!: number; currency!: string;
  @ApiProperty({ nullable: true, type: String }) reason!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) heldForReviewAt!: string | null;
  @ApiProperty({ nullable: true, type: Number }) ageHours!: number | null;
  @ApiProperty({ nullable: true, type: String }) providerId!: string | null;
  @ApiProperty({ nullable: true, type: String, description: 'District code only' }) district!: string | null;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) abortedAt!: string | null;
}
export class ReviewDecisionDto {
  paymentId!: string;
  @ApiProperty({ enum: ['RELEASED_TO_PROVIDER', 'REFUNDED_TO_PATIENT'] }) outcome!: string;
  amountMinor!: number;
  @ApiProperty({ required: false }) refundId?: string;
}
export class ImportResultDto { imported!: number }
