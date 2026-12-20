import { Type } from 'class-transformer';
import { IsArray, IsBoolean, IsIn, IsISO8601, IsInt, IsObject, IsOptional, IsString, Length, Min, ValidateNested } from 'class-validator';
import { CREDENTIAL_SUBJECTS, CREDENTIAL_TYPES } from './credential-rules';
import { ENTITY_KINDS, PERMISSIONS, PURPOSES, RELATIONSHIP_TYPES } from './relationship-rules';

export class RefDto {
  @IsIn(ENTITY_KINDS) kind!: string;
  @IsString() @Length(1, 128) id!: string;
}
export class RelationshipRequestDto {
  @IsIn(Object.keys(RELATIONSHIP_TYPES)) type!: string;
  @ValidateNested() @Type(() => RefDto) source!: RefDto;
  @ValidateNested() @Type(() => RefDto) target!: RefDto;
  @IsOptional() @IsString() @Length(1, 128) branchId?: string;
  @IsOptional() @IsBoolean() allBranches?: boolean;
  @IsOptional() @IsIn(['EG', 'SA', 'AE']) market?: string;
  @IsOptional() @IsArray() @IsIn(PERMISSIONS, { each: true }) permissions?: string[];
  @IsOptional() @IsObject() restrictions?: Record<string, unknown>;
  @IsOptional() @IsString() @Length(1, 128) agreementRef?: string;
  @IsOptional() @IsString() @Length(1, 256) evidenceRef?: string;
  @IsOptional() @IsISO8601() validFrom?: string;
  @IsOptional() @IsISO8601() validTo?: string;
}
export class RelationshipDecisionDto {
  @IsIn(['APPROVE', 'REJECT']) decision!: 'APPROVE' | 'REJECT';
  @IsInt() @Min(1) version!: number;
  @IsOptional() @IsString() @Length(1, 300) reason?: string;
}
export class RelationshipStatusDto {
  @IsIn(['SUSPENDED', 'ACTIVE', 'REVOKED', 'TERMINATED']) status!: 'SUSPENDED' | 'ACTIVE' | 'REVOKED' | 'TERMINATED';
  @IsInt() @Min(1) version!: number;
  @IsString() @Length(1, 300) reason!: string;
}
export class AuthorizeDto {
  @IsIn(PERMISSIONS) permission!: (typeof PERMISSIONS)[number];
  @IsOptional() @IsString() @Length(1, 128) organizationId?: string;
  @IsOptional() @IsString() @Length(1, 128) facilityId?: string;
  @IsOptional() @IsString() @Length(1, 128) branchId?: string;
  @IsOptional() @IsIn(PURPOSES) purpose?: string;
}
export class ProductAuthorizeDto {
  @IsString() @Length(1, 200) sub!: string;
  @IsIn(PERMISSIONS) permission!: (typeof PERMISSIONS)[number];
  @IsString() @Length(1, 120) localOrgId!: string;
  @IsOptional() @IsString() @Length(1, 120) localBranchId?: string;
  @IsOptional() @IsIn(PURPOSES) purpose?: string;
}
export class CredentialSubmitDto {
  @ValidateNested() @Type(() => RefDto) subject!: RefDto;
  @IsIn(CREDENTIAL_TYPES) type!: string;
  @IsString() @Length(1, 128) issuer!: string;
  @IsString() @Length(1, 128) number!: string;
  @IsOptional() @IsIn(['EG', 'SA', 'AE']) market?: string;
  @IsOptional() @IsArray() @IsString({ each: true }) scope?: string[];
  @IsISO8601() effectiveFrom!: string;
  @IsOptional() @IsISO8601() expiresAt?: string;
  @IsString() @Length(1, 256) evidenceRef!: string;
}
export class CredentialStatusDto {
  @IsIn(['VERIFIED', 'REJECTED', 'SUSPENDED', 'REVOKED']) status!: 'VERIFIED' | 'REJECTED' | 'SUSPENDED' | 'REVOKED';
  @IsInt() @Min(1) version!: number;
  @IsString() @Length(1, 300) reason!: string;
  @IsOptional() @IsString() @Length(1, 100) verificationMethod?: string;
  @IsOptional() @IsString() @Length(1, 200) verificationSource?: string;
}
export class ClaimIssueDto {
  @IsString() @Length(1, 128) practitionerId!: string;
  @IsOptional() @IsString() @Length(1, 128) intendedSub?: string;
  @IsOptional() @IsString() @Length(8, 20) intendedPhone?: string;
  @IsOptional() @IsString() @Length(1, 128) facilityId?: string;
}
export class ClaimRedeemDto {
  @IsString() @Length(20, 64) token!: string;
  @IsString() @Length(1, 256) evidenceRef!: string;
}
export class ClaimDecisionDto {
  @IsIn(['APPROVE', 'REJECT', 'REVOKE']) decision!: 'APPROVE' | 'REJECT' | 'REVOKE';
  @IsString() @Length(1, 300) reason!: string;
}
export class AccountDisputeDto {
  @IsString() @Length(1, 128) licenceNumber!: string;
  @IsOptional() @IsIn(['EG', 'SA', 'AE']) market?: string;
  @IsString() @Length(1, 256) evidenceRef!: string;
}
export class AccountDisputeDecisionDto {
  @IsIn(['UPHOLD', 'DISMISS']) decision!: 'UPHOLD' | 'DISMISS';
  @IsInt() @Min(1) version!: number;
  @IsString() @Length(1, 300) reason!: string;
}
export class RelationshipReasonDto {
  @IsString() @Length(1, 300) reason!: string;
}
export class TransferDto {
  /** A pending OWNS relationship, requested by the new owner with evidence. */
  @IsString() @Length(1, 128) relationshipId!: string;
  @IsInt() @Min(1) version!: number;
  @IsString() @Length(1, 300) reason!: string;
}
export const SUBJECT_KINDS = CREDENTIAL_SUBJECTS;
