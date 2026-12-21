import { ArrayMaxSize, ArrayMinSize, IsArray, IsIn, IsISO8601, IsObject, IsOptional, IsString, Matches, MaxLength, MinLength, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';
import { ENTITY_TYPES, MAPPING_PRODUCTS, ORG_CLASSIFICATIONS, PROFESSIONS, UNIT_KINDS, WORKFORCE_CATEGORIES, type EntityType } from './identity.types';
import { PLATFORM_SOURCES } from './identity-migration.service';

const ID = /^[A-Za-z0-9_.-]{1,80}$/;
const REF = /^[A-Za-z0-9_.:/-]{1,120}$/;
const MARKET = /^[A-Z]{2}$/;

class IdentityReasonDto { @IsString() @MinLength(3) @MaxLength(500) reason!: string }

export class IdentityCreatePractitionerDto {
  @Matches(MARKET) market!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameEn!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameAr!: string;
  @IsString() @MaxLength(60) specialty!: string;
  @Matches(ID) licenceAuthority!: string;
  @Matches(ID) licenceNumber!: string;
  @IsOptional() @IsISO8601() licenceValidTo?: string;
  @IsOptional() @Matches(REF) accountSub?: string;
  @IsOptional() @IsIn(PROFESSIONS) profession?: string;
  @IsOptional() @IsString() @MaxLength(200) displayName?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(10) @IsString({ each: true }) @MaxLength(60, { each: true }) titles?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) subSpecialties?: string[];
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) languages?: string[];
}
export class IdentityCreateFacilityDto {
  @Matches(MARKET) market!: string;
  @IsIn(['HOSPITAL', 'SURGICAL_CENTER', 'CLINIC', 'PHARMACY', 'LABORATORY', 'RADIOLOGY_CENTER', 'DENTAL_CLINIC', 'NURSING_CENTER']) kind!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameEn!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameAr!: string;
  @Matches(ID) licenceAuthority!: string;
  @Matches(ID) licenceNumber!: string;
  @IsOptional() @IsISO8601() licenceValidTo?: string;
}
export class IdentityCreateOrganizationDto {
  @Matches(MARKET) market!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(10) @IsIn(ORG_CLASSIFICATIONS, { each: true }) classifications!: string[];
  @IsString() @MinLength(2) @MaxLength(200) legalName!: string;
  @IsString() @MinLength(2) @MaxLength(200) legalNameAr!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(20) @IsString({ each: true }) tradingNames?: string[];
  @Matches(ID) registrationAuthority!: string;
  @Matches(ID) registrationNumber!: string;
}
export class IdentityCreateBranchDto {
  @Matches(ID) organizationId!: string;
  @IsOptional() @Matches(ID) facilityId?: string;
  @Matches(MARKET) market!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameEn!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameAr!: string;
  @IsOptional() @Matches(/^[A-Za-z_]+\/[A-Za-z_]+$/) timezone?: string;
  @IsOptional() @IsString() @MaxLength(400) address?: string;
}
export class IdentityCreateWorkforceDto {
  @Matches(MARKET) market!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameEn!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameAr!: string;
  @IsIn(WORKFORCE_CATEGORIES) category!: string;
  @IsOptional() @Matches(REF) accountSub?: string;
}
export class IdentityStatusDto extends IdentityReasonDto { @IsIn(['VERIFIED', 'SUSPENDED', 'CLOSED']) status!: 'VERIFIED' | 'SUSPENDED' | 'CLOSED' }
export class IdentityRegistrationDto {
  @IsIn(ENTITY_TYPES) entityType!: EntityType;
  @Matches(ID) entityId!: string;
  @Matches(MARKET) market!: string;
  @Matches(ID) authority!: string;
  @Matches(/^[A-Z_]{2,40}$/) scheme!: string;
  @IsString() @MinLength(1) @MaxLength(80) value!: string;
  @IsOptional() @IsISO8601() validTo?: string;
}
export class IdentityRevokeDto extends IdentityReasonDto {}
export class IdentityMappingDto {
  @IsIn(ENTITY_TYPES) entityType!: EntityType;
  @Matches(ID) canonicalId!: string;
  @IsIn(MAPPING_PRODUCTS) product!: string;
  @IsOptional() @Matches(REF) sourceOrgRef?: string;
  @Matches(REF) localId!: string;
}
export class IdentityMappingStatusDto extends IdentityReasonDto { @IsIn(['ACTIVE', 'SUSPENDED', 'REVOKED']) status!: 'ACTIVE' | 'SUSPENDED' | 'REVOKED' }
export class IdentityResolveDto {
  @IsIn(ENTITY_TYPES) entityType!: EntityType;
  @Matches(MARKET) market!: string;
  @Matches(ID) authority!: string;
  @IsString() @MinLength(1) @MaxLength(80) value!: string;
}
export class IdentityScanDto { @IsIn(ENTITY_TYPES) entityType!: EntityType }
export class IdentityDismissDto { @IsString() @MinLength(3) @MaxLength(500) note!: string }

class IdentityEvidencedDto extends IdentityReasonDto {
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(20) @Matches(REF, { each: true }) evidenceRefs!: string[];
}
export class IdentityMergeProposalDto extends IdentityEvidencedDto {
  @IsIn(ENTITY_TYPES) entityType!: EntityType;
  @Matches(ID) sourceId!: string;
  @Matches(ID) targetId!: string;
}
export class IdentityDisputeDto extends IdentityEvidencedDto {
  @IsIn(ENTITY_TYPES) entityType!: EntityType;
  @Matches(ID) entityId!: string;
}
export class IdentityDisputeResolveDto {
  @IsIn(['UPHELD', 'DISMISSED']) outcome!: 'UPHELD' | 'DISMISSED';
  @IsString() @MinLength(3) @MaxLength(500) resolution!: string;
}
export class IdentityUnitDto {
  @IsIn(UNIT_KINDS) kind!: 'DEPARTMENT' | 'COST_CENTER';
  @Matches(ID) code!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameEn!: string;
  @IsString() @MinLength(2) @MaxLength(200) nameAr!: string;
  @IsOptional() @Matches(ID) parentId?: string;
  @IsOptional() @Matches(ID) branchId?: string;
}
export class IdentityUnitDeactivateDto extends IdentityReasonDto {}
export class IdentityOperatorDto extends IdentityEvidencedDto { @Matches(ID) organizationId!: string }
export class IdentityUnmergeProposalDto extends IdentityEvidencedDto { @Matches(ID) mergeRecordId!: string }
export class IdentityCorrectionProposalDto extends IdentityEvidencedDto {
  @IsIn(ENTITY_TYPES) entityType!: EntityType;
  @Matches(ID) id!: string;
  /** Field names are checked against the per-type allow list in the service. */
  @IsObject() changes!: Record<string, unknown>;
}
export class IdentityApproveDto { @Matches(/^[a-f0-9]{64}$/) contentHash!: string }
export class IdentityRejectDto { @IsString() @MinLength(3) @MaxLength(500) note!: string }

export class IdentitySourceRecordDto {
  @IsIn(ENTITY_TYPES) entityType!: EntityType;
  @IsIn(MAPPING_PRODUCTS) product!: string;
  @IsOptional() @Matches(REF) sourceOrgRef?: string;
  @Matches(REF) localId!: string;
  @IsOptional() @Matches(MARKET) market?: string;
  @IsOptional() @IsString() @MaxLength(200) name?: string;
  @IsOptional() @Matches(ID) authority?: string;
  @IsOptional() @IsString() @MaxLength(80) number?: string;
}
export class IdentityDryRunDto {
  /** Either a platform source to discover, or the records a product exported. */
  @IsOptional() @IsIn(PLATFORM_SOURCES) platformSource?: (typeof PLATFORM_SOURCES)[number];
  @IsOptional() @IsArray() @ArrayMaxSize(5000) @ValidateNested({ each: true }) @Type(() => IdentitySourceRecordDto) records?: IdentitySourceRecordDto[];
}
export class IdentityMigrationProposalDto extends IdentityEvidencedDto { @IsIn(['MIGRATION_APPLY', 'MIGRATION_ROLLBACK']) kind!: 'MIGRATION_APPLY' | 'MIGRATION_ROLLBACK' }
