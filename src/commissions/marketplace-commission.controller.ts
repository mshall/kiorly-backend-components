import { Body, Controller, ForbiddenException, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { AuthUser, CurrentUser, Roles, StepUp } from '../common/auth';
import { COMMISSION_ACCESS, canCommission, commissionRolesFor, type CommissionCapability } from './commission-access';
import { MarketplaceCommissionService } from './marketplace-commission.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;

class DraftBody {
  @IsOptional() @IsString() @MaxLength(2) market?: string;
  @IsString() service!: string;
  @IsString() bookingSource!: string;
  @IsString() visitKind!: string;
  @IsOptional() @IsString() scope?: string;
  @IsOptional() @IsString() @MaxLength(128) scopeRef?: string;
  @IsInt() @Min(0) percentBps!: number;
  @IsOptional() @IsInt() @Min(0) capMinor?: number | null;
  @IsOptional() @IsBoolean() requiresPackageCap?: boolean;
  @IsString() @MaxLength(500) eligibilityNote!: string;
  @IsOptional() @IsString() @MaxLength(40) effectiveFrom?: string;
  @IsOptional() @IsString() @MaxLength(40) effectiveTo?: string | null;
  @IsOptional() @IsString() @MaxLength(200) ruleKey?: string;
}
class MarketplaceCommissionDecideBody { @IsBoolean() approve!: boolean; @IsOptional() @IsString() @MaxLength(300) note?: string }
class MarketplaceCommissionPreviewBody {
  @IsOptional() @IsString() market?: string;
  @IsString() service!: string;
  @IsString() bookingSource!: string;
  @IsBoolean() patientKnownToFacility!: boolean;
  @IsInt() collectedServiceMinor!: number;
  @IsOptional() @IsString() event?: string;
  @IsOptional() @IsString() facilityRef?: string;
  @IsOptional() @IsString() packageRef?: string;
  @IsOptional() @IsInt() refundServiceMinor?: number;
  @IsOptional() @IsInt() priorAccruedMinor?: number;
  @IsOptional() @IsInt() priorBasisMinor?: number;
}

/**
 * Marketplace commission rules (Egypt launch drafts).
 * Edit drafts: super_admin, ops_admin, marketing, growth_admin.
 * Publish: super_admin only (maker-checker, different person) — same gate as subscription pricing.
 */
@ApiTags('ops')
@Controller('admin/commissions/marketplace')
export class MarketplaceCommissionController {
  constructor(private readonly mx: MarketplaceCommissionService) {}
  private need(u: AuthUser, cap: CommissionCapability) {
    if (!canCommission(u.roles, cap)) throw new ForbiddenException({ code: 'COMMISSION_ROLE_REQUIRED', message: `Requires one of: ${COMMISSION_ACCESS[cap].join(', ')}` });
  }

  @ApiOkResponse(OBJ) @ApiOperation({ summary: 'List marketplace commission rules for a market (drafts + history). Edit path: Ops → Commissions → Marketplace.' })
  @Roles(...commissionRolesFor('readMarketplace'), ...commissionRolesFor('proposeMarketplace'), ...commissionRolesFor('read'))
  @Get()
  list(@CurrentUser() u: AuthUser, @Query('market') market?: string) {
    if (!canCommission(u.roles, 'readMarketplace') && !canCommission(u.roles, 'read') && !canCommission(u.roles, 'proposeMarketplace')) {
      this.need(u, 'readMarketplace');
    }
    return this.mx.list(market ?? 'EG');
  }

  @ApiOkResponse(OBJ) @Roles(...commissionRolesFor('proposeMarketplace')) @Post('drafts') @HttpCode(200)
  upsert(@CurrentUser() u: AuthUser, @Body() b: DraftBody) {
    return this.mx.upsertDraft({ actor: u.sub, ...b });
  }

  @ApiOkResponse(OBJ) @Roles(...commissionRolesFor('proposeMarketplace')) @Post(':id/submit') @HttpCode(200)
  submit(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.mx.submit({ id, actor: u.sub });
  }

  @ApiOkResponse(OBJ) @Roles(...commissionRolesFor('approveMarketplace')) @StepUp() @Post(':id/decide') @HttpCode(200)
  decide(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: MarketplaceCommissionDecideBody) {
    return this.mx.decide({ id, approve: b.approve, note: b.note, actor: u.sub });
  }

  @ApiOkResponse(OBJ) @Roles(...commissionRolesFor('proposeMarketplace')) @Post(':id/withdraw') @HttpCode(200)
  withdraw(@CurrentUser() u: AuthUser, @Param('id') id: string) {
    return this.mx.withdraw({ id, actor: u.sub });
  }

  @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Preview marketplace commission for an event (ACTIVE rules only; drafts never accrue).' })
  @Roles(...commissionRolesFor('readMarketplace'), ...commissionRolesFor('read'), ...commissionRolesFor('proposeMarketplace'))
  @Post('preview') @HttpCode(200)
  preview(@Body() b: MarketplaceCommissionPreviewBody) {
    return this.mx.preview(b);
  }
}
