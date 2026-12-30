import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { AuditIntegrityService } from './audit-integrity.service';

class AuditPendingDrainDto {
  @ApiProperty() pending!: number;
  @ApiProperty() dead!: number;
  @ApiProperty({ nullable: true, type: String, format: 'date-time', description: 'Earliest pending/dead audit event createdAt, or null when none is usable' }) oldest!: string | null;
}
class AuditSealResultDto {
  @ApiProperty() sealed!: boolean;
  @ApiProperty() seq!: number;
  @ApiPropertyOptional() rows?: number;
  @ApiPropertyOptional({ description: 'P12-30 additive: the chain that was sealed (kiorly = whole log)' }) chain?: string;
  @ApiPropertyOptional({ enum: ['NOTHING_TO_SEAL', 'CONFLICT', 'PENDING_DRAIN', 'DRAIN_UNAVAILABLE'], description: 'P12-30 additive reasons: PENDING_DRAIN / DRAIN_UNAVAILABLE write no checkpoint and no seal row' }) reason?: string;
  @ApiPropertyOptional({ type: AuditPendingDrainDto, description: 'Present with reason PENDING_DRAIN: unresolved audit events without a usable oldest createdAt' }) pendingDrain?: AuditPendingDrainDto;
  @ApiPropertyOptional({ type: String, isArray: true, description: 'Present with reason DRAIN_UNAVAILABLE: producers whose drain state could not be read' }) unavailableProducers?: string[];
}
class AuditVerifyFailureDto { @ApiProperty() seq!: number; @ApiProperty({ enum: ['HASH_MISMATCH', 'ROW_COUNT_MISMATCH', 'CHECKPOINT_CHAIN_BROKEN', 'SEQ_GAP'] }) reason!: string }
class AuditVerifyResultDto {
  @ApiProperty() ok!: boolean;
  @ApiProperty() checkpoints!: number;
  @ApiProperty() sealedRows!: number;
  @ApiProperty({ description: 'Rows newer than the last seal: reported, never counted as verified' }) unsealedRows!: number;
  @ApiProperty({ type: AuditVerifyFailureDto, isArray: true }) failures!: AuditVerifyFailureDto[];
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) lastSealedAt!: string | null;
  @ApiProperty({ format: 'date-time' }) verifiedAt!: string;
  @ApiProperty({ description: 'P12-30 additive: the chain verified (kiorly = whole log)' }) chain!: string;
  @ApiPropertyOptional({ type: AuditPendingDrainDto, nullable: true, description: 'P12-30 additive: drain state holding the seal back; null only when the drain is clean and every row up to now - margin is sealed' }) pendingDrain?: AuditPendingDrainDto | null;
  @ApiPropertyOptional({ enum: ['PENDING_DRAIN', 'DRAIN_UNAVAILABLE'], nullable: true, description: 'P12-30 additive PENDING_DRAIN marker (never a tampering failure)' }) pendingDrainState?: string | null;
}

class AuditAgeThresholdsDto {
  @ApiProperty() warnMs!: number;
  @ApiProperty() criticalMs!: number;
}
class AuditAgeDrainDto {
  @ApiProperty() pending!: number;
  @ApiProperty() dead!: number;
  @ApiProperty({ nullable: true, type: String, format: 'date-time' }) oldest!: string | null;
}
class AuditOwnerAgeAlertDto {
  @ApiProperty({ enum: ['owner-chain'] }) scope!: string;
  @ApiProperty({ enum: ['kiorly', 'comms'] }) chain!: string;
  @ApiProperty({ enum: ['OK', 'WARN', 'CRITICAL'], description: 'CRITICAL when the drain snapshot is unavailable/unusable (fail closed)' }) level!: string;
  @ApiProperty({ nullable: true, type: Number }) oldestAgeMs!: number | null;
  @ApiProperty({ type: String, isArray: true }) reasons!: string[];
  @ApiProperty({ type: AuditAgeThresholdsDto }) thresholds!: AuditAgeThresholdsDto;
  @ApiPropertyOptional({ type: AuditAgeDrainDto, nullable: true, description: 'Whole-chain aggregate drain state (owner outbox + every producer); null when unavailable' }) drain?: AuditAgeDrainDto | null;
  @ApiProperty({ type: String, isArray: true }) unavailableProducers!: string[];
  @ApiProperty({ format: 'date-time' }) checkedAt!: string;
}

/** G-P1-04 / E48: seal and verify the Kiorly audit log with the shared @kiorly/engines auditChain. */
@ApiTags('ops')
@Controller('admin/audit-integrity')
export class AuditIntegrityController {
  constructor(private readonly svc: AuditIntegrityService) {}

  @Roles('super_admin') @Post('seal') @HttpCode(200) @ApiOkResponse({ type: AuditSealResultDto })
  @ApiOperation({ summary: 'E48 seal every audit row older than one minute into the next checkpoint (audited as audit.seal)' })
  async seal(@CurrentUser() u: AuthUser) { const r = await this.svc.seal(u.sub); return { ...r, ...(r.sealed ? { upTo: undefined } : {}) }; }

  @Roles('ops_admin', 'super_admin') @Get('verify') @ApiOkResponse({ type: AuditVerifyResultDto })
  @ApiOperation({ summary: 'E48 recompute every sealed segment; an edit, delete or back-dated insert inside a sealed range fails with the checkpoint number' })
  async verify() { const r = await this.svc.verify(); return { ...r, lastSealedAt: r.lastSealedAt?.toISOString() ?? null }; }

  @Roles('ops_admin', 'super_admin') @Get('age-alert') @ApiOkResponse({ type: AuditOwnerAgeAlertDto })
  @ApiOperation({ summary: 'Q-715 whole-chain audit age alert (owner outbox + every producer): OK/WARN/CRITICAL on the oldest outstanding audit event; an unavailable drain is CRITICAL (fail closed)' })
  async ageAlert() { return this.svc.ageAlert(); }
}
