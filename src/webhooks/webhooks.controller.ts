import { Body, Controller, Get, Headers, HttpCode, Post, Query, Req } from '@nestjs/common';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString, MaxLength, MinLength } from 'class-validator';
import { ApiCreatedResponse, ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Public, Roles } from '../common/auth';
import { ApiError } from '../common/errors';
import { WebhooksService } from './webhooks.service';
import { InboundInboxItemDto, InboundReplayResultDto, WebhookAckDto } from './webhooks.dto';

export class InboxReplayBody {
  @IsString() @MinLength(3) @MaxLength(120) scope!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsString({ each: true }) @MaxLength(200, { each: true }) eventIds!: string[];
  @IsString() @MinLength(5) @MaxLength(300) reason!: string;
}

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

  @Roles('ops_admin', 'super_admin') @Get('inbox') @ApiOkResponse({ type: InboundInboxItemDto, isArray: true })
  @ApiOperation({ summary: 'G-P1-05 inbound dead letters (KX_INBOUND_DLQ_ENABLED): event id, type, sender scope, attempts, last error; never the envelope' })
  inbox(@Query('scope') scope?: string, @Query('state') state?: string) { return this.svc.inbox({ scope, state }); }

  @Roles('super_admin') @Post('inbox/replay') @HttpCode(200) @ApiOkResponse({ type: InboundReplayResultDto })
  @ApiOperation({ summary: 'G-P1-05 controlled replay: names the sender scope and up to 50 event ids; only DEAD rows of that scope are re-applied; audited with the reason' })
  replay(@CurrentUser() u: AuthUser, @Body() b: InboxReplayBody) { return this.svc.replay(u.sub, b); }
}
