import { Controller, Get, Logger, Headers, Param, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { createHash } from 'node:crypto';
import { Public } from '../common/auth';
import { notFound } from '../common/errors';
import { ReferenceFeedGuard } from './reference-feed.guard';
import { ReferenceCatalogueService } from './reference-catalogue.service';

/**
 * Signed reference-catalogue feed for the products (contracts 1.14.0). Authentication (see ReferenceFeedGuard): the control-plane product key, or the dedicated per-product reference feed client (`KIORLY_REFERENCE_FEED_CLIENTS`); the secret is never sent, and the page itself is signed with the same secret. Read only, no tenant data. `REFERENCE_FEED_DISABLED=true` makes both routes answer 404 (absent).
 */
@ApiExcludeController()
@Public()
@UseGuards(ReferenceFeedGuard)
@Controller('reference/v1')
export class ReferenceFeedController {
  private readonly log = new Logger('reference-feed');
  constructor(private readonly svc: ReferenceCatalogueService) {}
  private guard() { if (process.env.REFERENCE_FEED_DISABLED === 'true') throw notFound('NOT_FOUND', 'Not found'); }

  @Get('catalogues')
  catalogues(@Req() req: { product: string; feedKeyId?: string }) { this.guard(); this.log.log(`pull product=${req.product} keyId=${req.feedKeyId ?? '-'} route=catalogues`); return this.svc.feedCatalogues(req.product); }

  @Get(':kind/snapshot')
  async snapshot(@Req() req: { product: string; productSecret: string; feedKeyId?: string }, @Param('kind') kind: string, @Query('since') since: string | undefined, @Query('after') after: string | undefined, @Query('limit') limit: string | undefined, @Headers('if-none-match') inm: string | undefined, @Res({ passthrough: true }) res: Response): Promise<any> {
    this.guard();
    this.log.log(`pull product=${req.product} keyId=${req.feedKeyId ?? '-'} kind=${kind} since=${since ?? 0}`);
    const page = await this.svc.feedPage(req.product, req.productSecret, kind, { since, after, limit });
    const etag = `W/"${createHash('sha1').update(`${kind}|${since ?? 0}|${after ?? ''}|${limit ?? ''}|${page.snapshotSeq}|${page.items.length}`).digest('hex')}"`;
    res.setHeader('ETag', etag); res.setHeader('Cache-Control', 'no-cache');
    if (inm && inm === etag) { res.status(304); return; }
    return page;
  }
}
