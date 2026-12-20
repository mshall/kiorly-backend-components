import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Req, Res, UseGuards } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import type { Response } from 'express';
import { Public } from '../common/auth';
import { ApiError } from '../common/errors';
import { CommsProductGuard } from './comms.guard';
import { CommsService } from './comms.service';

/**
 * ADR-101 ingress, `/api/v1/comms/v1/*` (contract: @kiorly/contracts openapi/kiorex-communications.v1.openapi.json, the source of truth for this surface,
 * so this controller is excluded from the platform's own OpenAPI document). Product-key HMAC only (no user token): @Public() skips the Passport guard and
 * CommsProductGuard authenticates. Bodies are plain JSON validated by the contract, not by class-validator DTOs.
 */
@ApiExcludeController()
@Public()
@UseGuards(CommsProductGuard)
@Controller('comms/v1')
export class CommsController {
  constructor(private readonly svc: CommsService) {}

  @Post('requests')
  async create(@Req() req: any, @Headers('idempotency-key') key: string | undefined, @Body() body: unknown, @Res({ passthrough: true }) res: Response) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'VALIDATION_FAILED', 'Body must be a JSON object', { details: ['/'] });
    if (!key) throw new ApiError(400, 'IDEMPOTENCY_KEY_MISMATCH', 'Idempotency-Key header required');
    const r = await this.svc.request(req.product, key, body as Record<string, unknown>);
    res.status(r.status);
    return r.body;
  }
  @Get('requests/by-key/:key') byKey(@Req() req: any, @Param('key') key: string, @Query('orgId') orgId: string) {
    if (!orgId) throw new ApiError(400, 'VALIDATION_FAILED', 'orgId required', { details: ['/orgId'] });
    return this.svc.byKey(req.product, key, orgId);
  }
  @Get('requests/:id') get(@Req() req: any, @Param('id') id: string) { return this.svc.get(req.product, id); }
  @Post('requests/:id/cancel') @HttpCode(200) cancel(@Req() req: any, @Param('id') id: string) { return this.svc.cancel(req.product, id); }
  @Post('opt-outs') @HttpCode(204) async optOut(@Req() req: any, @Body() body: unknown) { await this.svc.optOut(req.product, (body ?? {}) as Record<string, unknown>); }
  @Get('purposes') purposes() { return this.svc.purposes(); }
  @Get('usage') usage(@Req() req: any, @Query('orgId') orgId: string, @Query('from') from: string, @Query('to') to: string) {
    const f = new Date(from), t = new Date(to);
    if (!orgId || Number.isNaN(f.getTime()) || Number.isNaN(t.getTime()) || t <= f) throw new ApiError(400, 'VALIDATION_FAILED', 'orgId, from and to required', { details: ['/orgId', '/from', '/to'] });
    return this.svc.usage(req.product, orgId, f, t);
  }
}
