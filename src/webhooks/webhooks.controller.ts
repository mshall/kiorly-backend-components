import { Controller, Headers, HttpCode, Post, Req } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/auth';
import { ApiError } from '../common/errors';
import { WebhooksService } from './webhooks.service';
import { WebhookAckDto } from './webhooks.dto';

/** Moved with the two inbox routes to webhooks-inbox-admin.controller.ts (P12-31); re-exported so a deep import of this path keeps working. */
export { InboxReplayBody } from './webhooks-inbox-admin.controller';

@ApiTags('webhooks')
@Controller('webhooks')
export class WebhooksController {
  constructor(private readonly svc: WebhooksService) {}

  @ApiOkResponse({ type: WebhookAckDto })

  @Public() @Post('kiorly') @HttpCode(200)
  @ApiOperation({ summary: 'Kiorly outbox webhook: X-Kiorly-Signature sha256=HMAC(ts.rawBody), de-duplicated on eventId' })
  async kiorly(@Req() req: any, @Headers('x-kiorly-signature') sig?: string, @Headers('x-kiorly-timestamp') ts?: string, @Headers('x-kiorly-event-id') hdrId?: string, @Headers('x-kiorly-client-key') clientKey?: string) {
    const raw: Buffer | undefined = req.rawBody;
    if (!raw) throw new ApiError(400, 'RAW_BODY_REQUIRED', 'raw body unavailable');
    return this.svc.receive(raw.toString('utf8'), { signature: sig, timestamp: ts, eventIdHeader: hdrId });
  }

  @ApiOkResponse({ type: WebhookAckDto })

  @Public() @Post('pharmacy') @HttpCode(200)
  @ApiOperation({ summary: 'Kiorly Pharmacy outbox webhook (OrderReady / OrderOutForDelivery / DispenseCompleted / OrderRejected): same signature scheme, KIORLY_PHARMACY_WEBHOOK_SECRET' })
  async pharmacy(@Req() req: any, @Headers('x-kiorly-signature') sig?: string, @Headers('x-kiorly-timestamp') ts?: string, @Headers('x-kiorly-event-id') hdrId?: string, @Headers('x-kiorly-client-key') clientKey?: string) {
    const raw: Buffer | undefined = req.rawBody;
    if (!raw) throw new ApiError(400, 'RAW_BODY_REQUIRED', 'raw body unavailable');
    return this.svc.receive(raw.toString('utf8'), { signature: sig, timestamp: ts, eventIdHeader: hdrId, clientKey }, 'pharmacy');
  }

  @ApiOkResponse({ type: WebhookAckDto })

  @Public() @Post('lab') @HttpCode(200)
  @ApiOperation({ summary: 'Kiorly Lab outbox webhook (LabResultReleased): same signature scheme, KIORLY_LAB_WEBHOOK_SECRET' })
  async lab(@Req() req: any, @Headers('x-kiorly-signature') sig?: string, @Headers('x-kiorly-timestamp') ts?: string, @Headers('x-kiorly-event-id') hdrId?: string, @Headers('x-kiorly-client-key') clientKey?: string) {
    const raw: Buffer | undefined = req.rawBody;
    if (!raw) throw new ApiError(400, 'RAW_BODY_REQUIRED', 'raw body unavailable');
    return this.svc.receive(raw.toString('utf8'), { signature: sig, timestamp: ts, eventIdHeader: hdrId, clientKey }, 'lab');
  }

  @ApiOkResponse({ type: WebhookAckDto })

  @Public() @Post('radiology') @HttpCode(200)
  @ApiOperation({ summary: 'Kiorly Radiology outbox webhook (RadiologyReportReleased, RadiologyCriticalFindingEscalated only): per-registration secret selected by X-Kiorly-Client-Key (PartnerRegistration kind RADIOLOGY, no env default), same signature scheme' })
  async radiology(@Req() req: any, @Headers('x-kiorly-signature') sig?: string, @Headers('x-kiorly-timestamp') ts?: string, @Headers('x-kiorly-event-id') hdrId?: string, @Headers('x-kiorly-client-key') clientKey?: string) {
    const raw: Buffer | undefined = req.rawBody;
    if (!raw) throw new ApiError(400, 'RAW_BODY_REQUIRED', 'raw body unavailable');
    return this.svc.receive(raw.toString('utf8'), { signature: sig, timestamp: ts, eventIdHeader: hdrId, clientKey }, 'radiology');
  }

  @Public() @Post('dental') @HttpCode(200)
  @ApiOperation({ summary: 'Kiorly Dental outbox webhook (the six vertical events only, contracts 1.59.0): per-registration secret selected by X-Kiorly-Client-Key (PartnerRegistration kind DENTAL, no env default), same signature scheme' })
  @ApiOkResponse({ type: WebhookAckDto })
  async dental(@Req() req: any, @Headers('x-kiorly-signature') sig?: string, @Headers('x-kiorly-timestamp') ts?: string, @Headers('x-kiorly-event-id') hdrId?: string, @Headers('x-kiorly-client-key') clientKey?: string) {
    const raw: Buffer | undefined = req.rawBody;
    if (!raw) throw new ApiError(400, 'RAW_BODY_REQUIRED', 'raw body unavailable');
    return this.svc.receive(raw.toString('utf8'), { signature: sig, timestamp: ts, eventIdHeader: hdrId, clientKey }, 'dental');
  }
}
