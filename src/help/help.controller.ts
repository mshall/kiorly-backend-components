import { Body, Controller, Get, Header, Param, Post, Query, Res } from '@nestjs/common';
import { ApiBearerAuth, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { INTERNAL_ROLE_NAMES } from '../auth/auth-public';
import { CurrentUser, Roles, type AuthUser } from '../common/auth';
import { HelpService } from './help.service';

const OBJ = { schema: { type: 'object', additionalProperties: true } };

/**
 * Permission-aware Help Center and role-aware User Guide (Workstream F). Every route authorizes from the caller's EFFECTIVE seats per request
 * (help-authz.ts); an article the caller may not read is indistinguishable from one that does not exist (404). Reading help grants no operational authority:
 * nothing here calls, proxies or unlocks another endpoint, and none of these routes returns operational data.
 */
@ApiTags('internal back office')
@ApiBearerAuth()
@Roles(...INTERNAL_ROLE_NAMES)
@Controller('admin/internal/help')
export class HelpController {
  constructor(private readonly svc: HelpService) {}

  @Get('catalogue') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help: the articles and role-family guides the caller may read (effective seats, not role names), with the caller\'s effective capabilities; language fallback ar|en|fr|es' })
  catalogue(@CurrentUser() u: AuthUser, @Query('lang') lang?: string) { return this.svc.catalogue(u, lang); }

  @Get('search') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help: search across authorized articles only (ar, en, fr, es); results and snippets never include an article the caller may not read' })
  search(@CurrentUser() u: AuthUser, @Query('q') q: string, @Query('lang') lang?: string) { return this.svc.search(u, q, lang); }

  @Get('context') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help: contextual articles for one console route (authorized only), used by the "Help" link on complex pages' })
  context(@CurrentUser() u: AuthUser, @Query('route') route: string, @Query('lang') lang?: string) { return this.svc.context(u, route, lang); }

  @Get('export') @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help: export of exactly the articles the caller may read (markdown in JSON); audited' })
  export(@CurrentUser() u: AuthUser, @Query('lang') lang?: string) { return this.svc.exportFor(u, lang); }

  @Get('articles/:id') @Header('Cache-Control', 'no-store') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help: one article; 404 when it does not exist OR the caller may not read it' })
  article(@CurrentUser() u: AuthUser, @Param('id') id: string, @Query('lang') lang?: string) { return this.svc.article(u, id, lang); }

  @Get('articles/:id/media/:file') @ApiOkResponse({ description: 'image/png', schema: { type: 'string', format: 'binary' } }) @ApiOperation({ summary: 'Help: a real screenshot of an article; same authorization as the article (404 otherwise); never cached by shared caches' })
  async media(@CurrentUser() u: AuthUser, @Param('id') id: string, @Param('file') file: string, @Res({ passthrough: true }) res: Response) {
    const m = await this.svc.mediaFor(u, id, file);
    res.setHeader('Content-Type', m.contentType); res.setHeader('Cache-Control', 'private, no-store'); res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('ETag', m.etag);
    return m.bytes;
  }

  @Post('feedback') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help: article feedback routed to the existing support tickets (GENERAL queue) with feature id, article version, app version and language; a comment with personal or secret data is refused' })
  feedback(@CurrentUser() u: AuthUser, @Body() b: Record<string, unknown>) { return this.svc.feedback(u, b); }

  @Get('governance') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help governance: lifecycle, archive state and history (help.govern capability)' })
  governance(@CurrentUser() u: AuthUser) { return this.svc.governance(u); }

  @Post('governance/articles/:id/archive') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help governance: archive an article (reason required; audited; reversible)' })
  archive(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { reason?: string }) { return this.svc.setArchived(u, id, true, b?.reason); }

  @Post('governance/articles/:id/restore') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Help governance: restore an archived article (reason required; audited)' })
  restore(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: { reason?: string }) { return this.svc.setArchived(u, id, false, b?.reason); }
}
