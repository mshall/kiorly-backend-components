import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { ContentI18nService, WRITE_ROLES } from './content-i18n.service';
import { TRANSLATION_ENTITIES, type TranslationEntity } from './content-i18n.core';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const LIST = { schema: { type: 'array', items: { type: 'object', additionalProperties: true } } } as const;

/**
 * Translation authoring for the four-language programme (W2-MP-CONTENT, W2-CMS-1): French and Spanish text of Kiorly templates, reference catalogue rows, CMS documents and
 * SEO settings. Versioned, maker-checker (the approver is never the author), nothing is deleted, rollback publishes a new version. CMS and SEO entities stay switched OFF
 * (KX_I18N_CMS_TRANSLATIONS) and nothing is rendered in fr or es for messaging until the language flags AND I18N_MESSAGING_FR_ES are ON and the text is reviewed.
 */
@ApiTags('ops')
@Roles(...WRITE_ROLES)
@Controller('admin/content-translations')
export class ContentI18nController {
  constructor(private readonly svc: ContentI18nService) {}

  @Get() @ApiOkResponse(LIST) @ApiOperation({ summary: 'Translation versions (filter by entity, entityKey, language, lifecycle)' })
  listTranslation(@Query('entity') entity?: string, @Query('entityKey') entityKey?: string, @Query('language') language?: string, @Query('lifecycle') lifecycle?: string, @Query('take') take?: string) {
    return this.svc.list({ entity, entityKey, language, lifecycle, take: take ? Number(take) : undefined });
  }
  @Get('coverage') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Coverage by entity, language and review status (MACHINE_DRAFT, NEEDS_NATIVE_REVIEW, HUMAN_REVIEWED, NATIVE_CRITICAL_APPROVED)' })
  coverageTranslation() { return this.svc.coverage(); }
  @Get('stale') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Published translations whose source text changed since they were written, and fields with no translation' })
  staleTranslation(@Query('entity') entity?: string) { return this.svc.staleReport(entity && (TRANSLATION_ENTITIES as readonly string[]).includes(entity) ? (entity as TranslationEntity) : undefined); }
  @Get('history') @ApiOkResponse(LIST) @ApiOperation({ summary: 'Every version of one field and language, newest first' })
  historyTranslation(@Query('entity') entity: string, @Query('entityKey') entityKey: string, @Query('field') field: string, @Query('language') language: string) { return this.svc.history(entity, entityKey, field, language); }
  @Get(':id/preview') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Preview with sample values: direction, SMS encoding and segments, push truncation, e-mail HTML. Writes nothing' })
  previewTranslation(@Param('id') id: string) { return this.svc.preview(id); }

  @Post('backfill') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Copy the in-code fr and es seeds into the table (never overwrites; dryRun counts only)' })
  backfillTranslation(@Body() b?: { dryRun?: boolean; entity?: string }) { return this.svc.backfill({ dryRun: b?.dryRun === true, ...(b?.entity && (TRANSLATION_ENTITIES as readonly string[]).includes(b.entity) ? { entity: b.entity as TranslationEntity } : {}) }); }
  @Post('drafts') @HttpCode(201) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Save a new DRAFT version ({ entity, entityKey, field, language, text, note })' })
  draftTranslation(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>): any { return this.svc.saveDraft(u, b ?? {}); }
  @Post('rollback') @HttpCode(201) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Publish a new version carrying an earlier approved version ({ entity, entityKey, field, language, toVersion })' })
  rollbackTranslation(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>): any { return this.svc.rollback(u, b ?? {}); }
  @Post('withdraw') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Withdraw the published translation of a field and language (recipients get the approved source again)' })
  withdrawTranslation(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>): any { return this.svc.withdraw(u, b ?? {}); }
  @Post(':id/submit') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'DRAFT to IN_REVIEW (the author)' })
  submitTranslation(@CurrentUser() u: AuthUser, @Param('id') id: string): any { return this.svc.submit(u, id); }
  @Post(':id/approve') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'A different person approves ({ reviewStatus: HUMAN_REVIEWED | NATIVE_CRITICAL_APPROVED }); a stale draft is refused' })
  approveTranslation(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { reviewStatus?: unknown; note?: unknown }): any { return this.svc.approveVersion(u, id, b ?? {}); }
  @Post(':id/reject') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'A different person rejects a draft in review' })
  rejectTranslation(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b?: { note?: unknown }): any { return this.svc.rejectVersion(u, id, b?.note); }
  @Post(':id/publish') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Publish an approved version (the previous published version becomes SUPERSEDED)' })
  publishTranslation(@CurrentUser() u: AuthUser, @Param('id') id: string): any { return this.svc.publish(u, id); }
  @Post(':id/vendor-status') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Record the vendor (WhatsApp / Meta) approval outcome a human obtained; nothing is submitted from here' })
  vendorTranslation(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { status?: unknown }): any { return this.svc.recordVendorStatus(u, id, b?.status); }
}
