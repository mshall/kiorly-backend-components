import { ApiProperty } from '@nestjs/swagger';

export class WebhookAckDto {
  @ApiProperty({ description: 'APPLIED | IGNORED | UNKNOWN_BOOKING | DUPLICATE (de-duplicated on eventId); other values are event-specific outcomes' }) status!: string;
}

/** G-P1-05: one inbound dead letter (never the envelope). */
export class InboundInboxItemDto {
  @ApiProperty() eventId!: string;
  @ApiProperty() type!: string;
  @ApiProperty({ description: 'Sender scope: kiorly | pharmacy:<registration> | lab:<registration> | radiology:<registration>' }) scope!: string;
  @ApiProperty({ enum: ['PROCESSED', 'FAILED', 'DEAD'] }) state!: string;
  @ApiProperty() attempts!: number;
  @ApiProperty({ nullable: true, type: String }) lastError!: string | null;
  @ApiProperty({ format: 'date-time' }) updatedAt!: string;
}
export class InboundReplayResultItemDto {
  @ApiProperty() eventId!: string;
  @ApiProperty({ enum: ['APPLIED', 'DUPLICATE_IGNORED', 'RETRY_SCHEDULED', 'DEAD_LETTERED', 'NOT_DUE', 'NO_CONSUMER'] }) outcome!: string;
}
export class InboundReplayResultDto {
  @ApiProperty({ description: 'DEAD rows of the named scope that were reset' }) reset!: number;
  @ApiProperty({ type: InboundReplayResultItemDto, isArray: true }) results!: InboundReplayResultItemDto[];
}
