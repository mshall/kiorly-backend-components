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
