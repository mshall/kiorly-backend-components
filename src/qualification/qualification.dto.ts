import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, MaxLength, MinLength } from 'class-validator';
import { DEVICE_CATEGORIES } from './qualification-core';

export class QualificationDeviceBody {
  @IsIn(DEVICE_CATEGORIES) category!: string;
  @IsString() @MinLength(2) @MaxLength(80) manufacturer!: string;
  @IsString() @MinLength(1) @MaxLength(80) model!: string;
  @IsOptional() @IsString() @MaxLength(60) firmware?: string;
  @IsString() @MinLength(2) @MaxLength(60) protocol!: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) @MaxLength(60, { each: true }) capabilities?: string[];
  @IsOptional() @IsString() @MaxLength(1000) configuration?: string;
  @IsOptional() @IsString() @MaxLength(1000) knownLimitations?: string;
  @IsOptional() @IsArray() @ArrayMaxSize(30) @IsString({ each: true }) @MaxLength(60, { each: true }) productVersions?: string[];
}
export class QualificationProfileBody {
  @IsString() @MinLength(2) @MaxLength(100) ownerRef!: string;
  @IsOptional() @IsString() @MaxLength(1000) knownLimitations?: string;
}
export class EvidenceBody {
  @IsIn(['DEVICE', 'INTEGRATION']) subjectKind!: 'DEVICE' | 'INTEGRATION';
  @IsString() @MinLength(1) @MaxLength(100) subjectRef!: string;
  @IsString() @MaxLength(40) level!: string;
  @IsIn(['LOCAL', 'TEST', 'UAT', 'PRODUCTION']) environment!: string;
  /** Where the proof is kept (test report, certificate, ticket). Never a credential. */
  @IsString() @MinLength(4) @MaxLength(300) evidenceRef!: string;
  @IsOptional() @IsString() @MaxLength(500) note?: string;
}
