import { Controller, Get, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { OpsOnly } from '../common/auth';
import { AuditRecoveryService, type AuditRecoveryView, type LocalAuditAgeAlert } from './audit-recovery.service';


class AuditAgeDrainDto {
  @ApiProperty() pending!: number;
  @ApiProperty() dead!: number;
  @ApiProperty({ nullable: true, type: String, format: 'date-time', description: 'Earliest outstanding audit event createdAt, or null when none is usable' }) oldest!: string | null;
}
class AuditAgeThresholdsDto {
  @ApiProperty({ description: 'WARN threshold on the oldest outstanding audit event, ms' }) warnMs!: number;
  @ApiProperty({ description: 'CRITICAL threshold on the oldest outstanding audit event, ms' }) criticalMs!: number;
}
class LocalAuditAgeAlertDto {
  @ApiProperty({ enum: ['local-outbox'] }) scope!: string;
  @ApiProperty({ enum: ['OK', 'WARN', 'CRITICAL'], description: 'CRITICAL when the state is unavailable/unusable (fail closed, never a silent OK)' }) level!: string;
  @ApiProperty({ nullable: true, type: Number, description: 'Age of the oldest outstanding audit event in ms' }) oldestAgeMs!: number | null;
  @ApiProperty({ type: String, isArray: true }) reasons!: string[];
  @ApiProperty({ type: AuditAgeThresholdsDto }) thresholds!: AuditAgeThresholdsDto;
  @ApiPropertyOptional({ type: AuditAgeDrainDto, nullable: true, description: 'The local unbounded audit drain state; null when it could not be read' }) state?: AuditAgeDrainDto | null;
  @ApiProperty({ format: 'date-time' }) checkedAt!: string;
}
class AuditRecoveryPlanDto {
  @ApiProperty({ enum: ['REPLAY', 'QUARANTINE_REVIEW', 'NONE'], isArray: true }) allowed!: string[];
  @ApiProperty({ description: 'true when an operator must act (DEAD/QUARANTINED or an inconsistent row)' }) requiresOperator!: boolean;
  @ApiProperty({ type: String, isArray: true }) reasons!: string[];
}
class AuditRecoveryItemDto {
  @ApiProperty() id!: string;
  @ApiProperty({ enum: ['DEAD', 'QUARANTINED'] }) status!: string;
  @ApiProperty() attempts!: number;
  @ApiProperty() quarantined!: boolean;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) nextAttemptAt!: string | null;
  @ApiProperty({ type: AuditRecoveryPlanDto }) plan!: AuditRecoveryPlanDto;
}
class AuditRecoverySummaryDto {
  @ApiProperty() total!: number;
  @ApiProperty() operatorRequired!: number;
  @ApiProperty() replayable!: number;
  @ApiProperty() reviewOnly!: number;
}
class AuditRecoveryViewDto {
  @ApiProperty({ enum: ['local-outbox'] }) scope!: string;
  @ApiProperty({ format: 'date-time' }) generatedAt!: string;
  @ApiProperty({ type: LocalAuditAgeAlertDto }) ageAlert!: LocalAuditAgeAlertDto;
  @ApiProperty({ type: [AuditRecoveryItemDto] }) items!: AuditRecoveryItemDto[];
  @ApiProperty({ type: AuditRecoverySummaryDto }) summary!: AuditRecoverySummaryDto;
}

/**
 * Q-715 slice 3: operator read routes for the audit outbox, mounted in OpsModule beside the existing outbox monitor (`GET admin/outbox`) and replay
 * (`POST admin/outbox/:id/replay`). Read-only: no route here writes. `@OpsOnly()` is the same gate as the outbox monitor (OPS_ROLES).
 */
@ApiTags('ops')
@OpsOnly()
@Controller('admin/outbox')
export class AuditRecoveryController {
  constructor(private readonly svc: AuditRecoveryService) {}

  @Get('audit-age-alert') @ApiOkResponse({ type: LocalAuditAgeAlertDto })
  @ApiOperation({ summary: 'Q-715 audit age alert of the local outbox: OK/WARN/CRITICAL on the oldest outstanding audit event (fail closed)' })
  ageAlert(): Promise<LocalAuditAgeAlert> {
    return this.svc.ageAlert();
  }

  @Get('audit-recovery') @ApiOkResponse({ type: AuditRecoveryViewDto })
  @ApiOperation({ summary: 'Q-715 operator recovery read: outstanding DEAD/QUARANTINED audit rows with the recovery plan per row (REPLAY / QUARANTINE_REVIEW) and the age alert; bounded take 1..200' })
  recovery(@Query('take') take?: string): Promise<AuditRecoveryView> {
    return this.svc.recovery({ take });
  }
}
