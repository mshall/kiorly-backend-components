import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const LEVELS = ['IA0', 'IA1', 'IA2', 'IA3', 'IA4'];

export class EmpiErrorDto {
  @ApiProperty({ example: 'MASTER_NOT_FOUND' }) code!: string;
  @ApiProperty() message!: string;
}
export class EmpiMasterDto {
  @ApiProperty() kupid!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ enum: ['ACTIVE', 'MERGED', 'SUSPENDED'] }) status!: string;
}
export class EmpiAssessmentDto {
  @ApiProperty({ enum: LEVELS }) level!: string;
  @ApiProperty({ type: String, isArray: true }) reasons!: string[];
  @ApiProperty() legalIdentityNotEstablished!: boolean;
  @ApiPropertyOptional({ type: String, isArray: true }) ignoredEvidence?: string[];
}
export class EmpiSourceDto {
  @ApiProperty() sourceRef!: string;
  @ApiProperty({ type: String, nullable: true }) ownerRef!: string | null;
  @ApiProperty({ type: String, isArray: true }) allowedKinds!: string[];
  @ApiProperty({ type: String, isArray: true }) allowedMethods!: string[];
  @ApiProperty() holderBindingAllowed!: boolean;
  @ApiProperty({ enum: ['PENDING', 'ACTIVE', 'DISABLED'] }) status!: string;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiProperty({ type: String, nullable: true }) createdBy!: string | null;
  @ApiProperty({ type: String, nullable: true }) approvedBy!: string | null;
  @ApiProperty({ type: String, nullable: true }) approvedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) disabledBy!: string | null;
  @ApiProperty({ type: String, nullable: true }) disabledAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) disableReason!: string | null;
}
export class EmpiSourceStatusDto {
  @ApiProperty() sourceRef!: string;
  @ApiProperty({ enum: ['PENDING', 'ACTIVE'] }) status!: string;
}
export class EmpiSourceDisabledDto {
  @ApiProperty() sourceRef!: string;
  @ApiProperty({ enum: ['DISABLED'] }) status!: string;
  @ApiProperty() reassessedIdentities!: number;
  @ApiProperty() revokedBindings!: number;
}
export class EmpiEvidenceRecordedDto {
  @ApiProperty() evidenceId!: string;
  @ApiProperty({ type: EmpiAssessmentDto }) assessment!: EmpiAssessmentDto;
}
export class EmpiEvidenceRevokedDto {
  @ApiProperty({ type: EmpiAssessmentDto }) assessment!: EmpiAssessmentDto;
}
export class EmpiDocumentBoundDto {
  @ApiProperty() documentId!: string;
}
export class EmpiMappingDto {
  @ApiProperty() mappingId!: string;
  @ApiProperty() kupid!: string;
  @ApiProperty() orgRef!: string;
  @ApiProperty() localPatientRef!: string;
  @ApiProperty({ enum: ['ACTIVE', 'SUSPENDED', 'REVOKED'] }) status!: string;
  @ApiProperty({ format: 'date-time' }) linkedAt!: string;
  @ApiProperty({ enum: LEVELS }) assuranceAtLink!: string;
  @ApiProperty() matchOutcome!: string;
  @ApiProperty() resolutionState!: string;
}
export class EmpiMappingRevokedDto {
  @ApiProperty() mappingId!: string;
  @ApiProperty({ enum: ['REVOKED'] }) status!: string;
}
export class EmpiResolvedDto {
  @ApiProperty() kupid!: string;
  @ApiProperty() mappingId!: string;
}
export class EmpiProposalDto {
  @ApiProperty() proposalId!: string;
  @ApiProperty({ enum: ['MERGE', 'UNMERGE'] }) kind!: string;
  @ApiProperty({ type: String, nullable: true }) targetMergeId!: string | null;
  @ApiProperty() sourceKupid!: string;
  @ApiProperty() survivorKupid!: string;
  @ApiProperty() makerSub!: string;
  @ApiProperty() reason!: string;
  @ApiProperty({ enum: ['PROPOSED', 'APPROVED', 'REJECTED', 'WITHDRAWN', 'SUPERSEDED'] }) status!: string;
  @ApiProperty({ type: String, nullable: true }) checkerSub!: string | null;
  @ApiProperty({ type: String, nullable: true }) decidedAt!: string | null;
  @ApiProperty({ type: String, nullable: true }) mergeId!: string | null;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
}
export class EmpiProposalCreatedDto {
  @ApiProperty() proposalId!: string;
}
export class EmpiDecisionDto {
  @ApiProperty({ enum: ['APPROVED', 'REJECTED'] }) status!: string;
  @ApiPropertyOptional() mergeId?: string;
}
