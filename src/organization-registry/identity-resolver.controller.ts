import { Body, Controller, HttpCode, Post, Req, UseGuards } from '@nestjs/common';
import { ApiOkResponse, ApiTags } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsIn, IsOptional, IsString, Matches, MaxLength, ValidateNested } from 'class-validator';
import { Public } from '../common/auth';
import { forbidden } from '../common/errors';
import { ProductKeyGuard } from '../control-plane/control-plane-public';
import { OrganizationRegistryService } from './organization-registry.service';

const PRODUCT_KEYS: Record<string, string> = { CLINIC: 'kiorly-clinic', DENTAL: 'kiorly-dental', PHARMACY: 'kiorly-pharmacy', LAB: 'kiorly-lab', RADIOLOGY: 'kiorly-radiology' };

class IdentityLicenceDto {
  @Matches(/^[A-Za-z0-9_.-]{1,80}$/) authority!: string;
  @IsString() @MaxLength(80) number!: string;
  @IsOptional() @IsString() @MaxLength(40) validTo?: string;
}
class IdentityAccountDto {
  @IsString() @MaxLength(300) issuer!: string;
  @IsString() @MaxLength(200) subject!: string;
}
/** @kiorly/contracts identity-mapping v1 `LocalIdentityRecord`. Names travel in the contract and are ignored here. */
export class IdentityLocalIdentityRecordDto {
  @IsIn(['1']) contractVersion!: string;
  @IsIn(Object.keys(PRODUCT_KEYS)) product!: string;
  @IsIn(['PRACTITIONER', 'ORGANIZATION', 'FACILITY', 'BRANCH']) kind!: 'PRACTITIONER' | 'ORGANIZATION' | 'FACILITY' | 'BRANCH';
  @IsString() @MaxLength(120) localOrgId!: string;
  @IsString() @MaxLength(120) localId!: string;
  @Matches(/^[A-Z]{2}$/) market!: string;
  @IsOptional() @IsString() @MaxLength(200) nameEn?: string;
  @IsOptional() @IsString() @MaxLength(200) nameAr?: string;
  @IsArray() @ArrayMaxSize(10) @ValidateNested({ each: true }) @Type(() => IdentityLicenceDto) licences!: IdentityLicenceDto[];
  @IsOptional() @ValidateNested() @Type(() => IdentityAccountDto) account?: IdentityAccountDto;
  @IsOptional() @IsString() @MaxLength(120) parentLocalId?: string;
  @IsOptional() @IsString() @MaxLength(120) classification?: string;
}

/** The registry lookup a product's `RegistryResolver` calls: product-key HMAC, exact keys only, ids and status only. */
@ApiTags('identity')
@Controller('identity-resolver')
export class IdentityResolverController {
  constructor(private readonly registry: OrganizationRegistryService) {}

  @Public() @UseGuards(ProductKeyGuard) @Post('matches') @HttpCode(200)
  @ApiOkResponse({ schema: { type: 'object', required: ['matches'], properties: { matches: { type: 'array', items: { type: 'object', additionalProperties: true } } } } })
  matches(@Req() req: { product?: string }, @Body() b: IdentityLocalIdentityRecordDto) {
    if (req.product !== PRODUCT_KEYS[b.product]) throw forbidden('PRODUCT_NOT_ALLOWED', 'A product resolves only its own records');
    return this.registry.matchForProduct(req.product, b);
  }
}
