import { Controller, Get, Param, Res } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../common/auth';
import { ControlCenterCmsDamService } from './control-center-cms-dam.service';
import {
  DAM_PUBLIC_DENY_CACHE_CONTROL,
  damPublicBytesCacheControl,
  damPublicMetaCacheControl,
} from './control-center-cms-dam-delivery';

const OBJ = { schema: { type: 'object', additionalProperties: true } };
const BYTES = {
  description: 'CLEAN ACTIVE DAM bytes (image/png, image/jpeg, image/webp, application/pdf)',
  content: {
    'application/octet-stream': { schema: { type: 'string', format: 'binary' } },
    'image/png': { schema: { type: 'string', format: 'binary' } },
    'image/jpeg': { schema: { type: 'string', format: 'binary' } },
    'image/webp': { schema: { type: 'string', format: 'binary' } },
    'application/pdf': { schema: { type: 'string', format: 'binary' } },
  },
};

/**
 * R11-12 — unauthenticated public delivery of approved CLEAN marketing DAM assets.
 * Classification: PUBLIC (`public/` prefix). Non-CLEAN / archived / missing → 404 + no-store.
 * Clinical attachments are never minted onto this path.
 */
@ApiTags('public-cms')
@Controller('public/cms-dam')
export class ControlCenterCmsDamPublicController {
  constructor(private readonly svc: ControlCenterCmsDamService) {}

  @Public()
  @Get(':id')
  @ApiOkResponse(OBJ)
  @ApiOperation({ summary: 'Public metadata for a CLEAN ACTIVE CMS DAM asset (alt text, version-aware URL)' })
  async metadata(@Param('id') id: string, @Res() res: Response) {
    const meta = await this.svc.publicMetadata(id);
    if (!meta) {
      res.status(404).set({
        'Cache-Control': DAM_PUBLIC_DENY_CACHE_CONTROL,
        'X-Content-Type-Options': 'nosniff',
      }).json({ code: 'DAM_NOT_PUBLIC', message: 'asset is not publicly available' });
      return;
    }
    res.status(200).set({
      'Cache-Control': damPublicMetaCacheControl(true),
      'X-Content-Type-Options': 'nosniff',
    }).json(meta);
  }

  @Public()
  @Get(':id/file')
  @ApiOkResponse(BYTES)
  @ApiOperation({ summary: 'Public bytes for the current CLEAN ACTIVE DAM version' })
  async currentFile(@Param('id') id: string, @Res() res: Response) {
    await this.sendBytes(id, undefined, res);
  }

  @Public()
  @Get(':id/v/:version')
  @ApiOkResponse(BYTES)
  @ApiOperation({ summary: 'Public bytes for a specific CLEAN ACTIVE DAM version (version-aware cache key)' })
  async versionedFile(@Param('id') id: string, @Param('version') version: string, @Res() res: Response) {
    await this.sendBytes(id, version, res);
  }

  private async sendBytes(id: string, version: string | undefined, res: Response) {
    const file = await this.svc.publicBytes(id, version);
    if (!file) {
      res.status(404).set({
        'Cache-Control': DAM_PUBLIC_DENY_CACHE_CONTROL,
        'X-Content-Type-Options': 'nosniff',
      }).json({ code: 'DAM_NOT_PUBLIC', message: 'asset is not publicly available' });
      return;
    }
    const inline = file.mimeType.startsWith('image/');
    res.status(200).set({
      'Content-Type': file.mimeType,
      'Content-Length': String(file.bytes.length),
      'Cache-Control': damPublicBytesCacheControl(true),
      'X-Content-Type-Options': 'nosniff',
      ETag: `"${file.sha256}"`,
      'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${file.filename.replace(/"/g, '')}"`,
    }).send(file.bytes);
  }
}
