import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiProperty, ApiPropertyOptional, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { AuditIntegrityService } from './audit-integrity.service';

class AuditSealResultDto {
  @ApiProperty() sealed!: boolean;
  @ApiProperty() seq!: number;
  @ApiPropertyOptional() rows?: number;
  @ApiPropertyOptional({ enum: ['NOTHING_TO_SEAL', 'CONFLICT'] }) reason?: string;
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
}
