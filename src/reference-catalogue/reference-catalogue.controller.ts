import { BadRequestException, Body, Controller, Get, Header, HttpCode, Param, Patch, Post, Put, Query, Req, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { CurrentUser, OpsOnly, SuperAdminOnly, type AuthUser } from '../common/auth';
import { ReferenceCatalogueService, type ItemFilters } from './reference-catalogue.service';
import { ReferenceImportService, type ImportCreateInput } from './reference-import.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const CSV = { content: { 'text/csv': { schema: { type: 'string' } } } } as const;

/**
 * Kiorly admin and Kiorly console: Reference catalogues (ADR-063). Everyone with an ops role reads. IMPORTING (create, upload, submit, cancel, rollback request) is for `super_admin` and the Kiorly-only
 * `kiorly_admin`; APPROVING or REJECTING is `super_admin` only and never the person who made the import (maker-checker, repeated by a database CHECK).
 */
@ApiTags('ops')
@Controller('admin/reference-catalogues')
export class ReferenceCatalogueAdminController {
  constructor(private readonly svc: ReferenceCatalogueService, private readonly imports: ReferenceImportService) {}

  @OpsOnly() @Get() @ApiOkResponse(OBJ) @ApiOperation({ summary: 'The two catalogues with licence, attribution, as-of date, snapshot, counts and what the caller may do' })
  overview(@CurrentUser() u: AuthUser) { return this.svc.overview(u); }

  // import routes with a literal first segment come before the :kind routes
  @OpsOnly() @Get('imports/:id') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'One import with validation counts, the diff against the current version and its provenance' })
  getImport(@Param('id') id: string) { return this.imports.get(id); }

  @OpsOnly() @Get('imports/:id/issues') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Validation issues of an import (keyset), optional ?severity=ERROR|WARNING' })
  issues(@Param('id') id: string, @Query('severity') severity?: string, @Query('cursor') cursor?: string) { return this.imports.issues(id, { severity, cursor }); }

  @OpsOnly() @Get('imports/:id/diff.csv') @Header('Content-Type', 'text/csv; charset=utf-8') @ApiOkResponse(CSV) @ApiOperation({ summary: 'Every added, changed and withdrawn row of the diff as CSV' })
  diffCsv(@Param('id') id: string) { return this.imports.diffCsv(id); }

  @SuperAdminOnly() @Put('imports/:id/file') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Upload the CSV or XLSX file of an import (application/octet-stream, ?name=file name). Validates, stages and compares it with the current version; the maker only' })
  upload(@CurrentUser() u: AuthUser, @Param('id') id: string, @Req() req: { body: unknown }, @Query('name') name?: string) {
    if (!Buffer.isBuffer(req.body)) throw new BadRequestException({ code: 'BAD_UPLOAD', message: 'Send the file as application/octet-stream' });
    return this.imports.uploadFile(u, id, (name ?? 'upload').slice(0, 200), req.body);
  }

  @SuperAdminOnly() @Post('imports/:id/rediff') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Compare the staged rows with the catalogue as it is now (after another import was applied)' })
  rediff(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.imports.rediff(u, id); }

  @SuperAdminOnly() @Post('imports/:id/submit') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Send a validated import for approval by a different super admin (warnings must be acknowledged)' })
  submit(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { acknowledgeWarnings?: unknown }) { return this.imports.submit(u, id, b ?? {}); }

  @SuperAdminOnly() @Post('imports/:id/cancel') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'The maker withdraws an import that is not decided yet' })
  cancel(@CurrentUser() u: AuthUser, @Param('id') id: string) { return this.imports.cancel(u, id); }

  @SuperAdminOnly() @Post('imports/:id/approve') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'A super admin other than the maker approves: applied in one transaction, new snapshot published (403 TWO_PERSON_RULE for the maker)' })
  approve(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b?: { note?: unknown }) { return this.imports.approve(u, id, b?.note); }

  @SuperAdminOnly() @Post('imports/:id/reject') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'A super admin other than the maker rejects with a reason; the import stays in the history' })
  reject(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b?: { note?: unknown }) { return this.imports.reject(u, id, b?.note); }

  @OpsOnly() @Get(':kind/items') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Items of a catalogue: search (Arabic-aware, trigram), filters, keyset pagination' })
  items(@Param('kind') kind: string, @Query() q: ItemFilters) { return this.svc.items(kind, q); }

  @OpsOnly() @Get(':kind/facets') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Distinct forms, groups and statuses for the filter menus' })
  facets(@Param('kind') kind: string) { return this.svc.facets(kind); }

  @OpsOnly() @Get(':kind/items/:itemKey') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'One item with its full version history and provenance' })
  item(@Param('kind') kind: string, @Param('itemKey') itemKey: string) { return this.svc.item(kind, itemKey); }

  @OpsOnly() @Get(':kind/export.csv') @ApiOkResponse(CSV) @ApiOperation({ summary: 'CSV of the current filter with the licence and attribution block; audited, rate limited, refused while the licence record does not allow export' })
  async exportCsv(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Query() q: ItemFilters, @Res({ passthrough: true }) res: Response) {
    const out = await this.svc.exportCsv(u, kind, q);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8'); res.setHeader('Content-Disposition', `attachment; filename="${out.name}"`);
    return out.body;
  }

  @OpsOnly() @Get(':kind/imports') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Imports of a catalogue, newest first (rejected and cancelled ones stay)' })
  listImports(@Param('kind') kind: string) { return this.imports.list(kind); }

  @SuperAdminOnly() @Post(':kind/imports') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Start an import: source, as-of date, licence and licence evidence are required before a file can be added' })
  create(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Body() b: ImportCreateInput) { return this.imports.create(u, kind, b ?? {}); }

  @SuperAdminOnly() @Post(':kind/restore') @HttpCode(201) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Rollback by publishing a previous snapshot: creates a NEW import (maker-checker) that republishes the catalogue as it was at toSnapshotSeq. Nothing is deleted' })
  restore(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Body() b: { toSnapshotSeq?: unknown; note?: unknown }) { return this.imports.restore(u, kind, b ?? {}); }

  @SuperAdminOnly() @Patch(':kind') @HttpCode(200) @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Super admin: switch export on or off for a catalogue, with a reason (a record of the licence or counsel decision); audited' })
  patch(@CurrentUser() u: AuthUser, @Param('kind') kind: string, @Body() b: { exportAllowed?: unknown; reason?: unknown }) { return this.svc.setExportAllowed(u, kind, b?.exportAllowed, b?.reason); }
}
