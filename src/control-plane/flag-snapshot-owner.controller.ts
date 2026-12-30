import { Controller, Get, Headers, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiHeader, ApiOkResponse, ApiOperation, ApiQuery, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../common/auth';
import { badRequest, forbidden } from '../common/errors';
import { FlagSnapshotDto } from './control-plane.dto';
import { FlagsService } from './flags.service';
import { ProductKeyGuard } from './product-key.guard';

/**
 * Q-794: the ONLY route of the snapshot-only owner process (`FlagSnapshotOwnerModule`). Same contract as `ControlPlaneController.snapshot`
 * (product-key HMAC, `?product=` must match the key, ETag and 304); nothing else of the control plane is served here.
 */
@ApiTags('control-plane')
@Controller()
export class FlagSnapshotOwnerController {
  constructor(private readonly flags: FlagsService) {}

  @ApiOkResponse({ type: FlagSnapshotDto })
  @Public() @UseGuards(ProductKeyGuard) @Get('control/v1/flags/snapshot')
  @ApiOperation({ summary: 'Signed flag snapshot per product (ETag, poll every 30 s), snapshot-only owner process' })
  @ApiQuery({ name: 'product', required: true })
  @ApiHeader({ name: 'X-Kiorly-Product-Key', required: true })
  @ApiHeader({ name: 'If-None-Match', required: false })
  async snapshot(@Query('product') product: string, @Req() req: any, @Headers('if-none-match') inm: string | undefined, @Res({ passthrough: true }) res: Response) {
    if (!product) throw badRequest('PRODUCT_REQUIRED', 'product query param required');
    if (req.product !== product) throw forbidden('PRODUCT_KEY_MISMATCH', 'Key does not belong to that product');
    const snap = await this.flags.snapshot(product, { touch: true });
    res.setHeader('ETag', snap.etag);
    res.setHeader('Cache-Control', 'no-cache');
    if (inm && inm === snap.etag) {
      res.status(304);
      return;
    }
    return snap.body;
  }
}
