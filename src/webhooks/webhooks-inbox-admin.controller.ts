import { Body, Controller, Get, HttpCode, Post, Query } from '@nestjs/common';
import { ArrayMaxSize, ArrayMinSize, IsArray, IsString, MaxLength, MinLength } from 'class-validator';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { AuthUser, CurrentUser, Roles } from '../common/auth';
import { WebhooksService } from './webhooks.service';
import { InboundInboxItemDto, InboundReplayResultDto } from './webhooks.dto';

export class InboxReplayBody {
  @IsString() @MinLength(3) @MaxLength(120) scope!: string;
  @IsArray() @ArrayMinSize(1) @ArrayMaxSize(50) @IsString({ each: true }) @MaxLength(200, { each: true }) eventIds!: string[];
  @IsString() @MinLength(5) @MaxLength(300) reason!: string;
}

/**
 * The two inbound dead-letter admin routes, split out of `WebhooksController` (P12-31) so a process that does not own the inbox can leave them unmounted
 * (S5 root exclusion of `WebhooksInboxAdminModule`) while the five public receivers stay on `WebhooksModule`. Paths, role guards, DTOs and handler names are
 * unchanged. `operationId` is pinned to the pre-split `WebhooksController_<method>` so the OpenAPI document and every inventory keyed by it stay 0-diff.
 */
@ApiTags('webhooks')
@Controller('webhooks')
export class WebhooksInboxAdminController {
  constructor(private readonly svc: WebhooksService) {}

  @Roles('ops_admin', 'super_admin') @Get('inbox') @ApiOkResponse({ type: InboundInboxItemDto, isArray: true })
  @ApiOperation({ operationId: 'WebhooksController_inbox', summary: 'G-P1-05 inbound dead letters (KX_INBOUND_DLQ_ENABLED): event id, type, sender scope, attempts, last error; never the envelope' })
  inbox(@Query('scope') scope?: string, @Query('state') state?: string) { return this.svc.inbox({ scope, state }); }

  @Roles('super_admin') @Post('inbox/replay') @HttpCode(200) @ApiOkResponse({ type: InboundReplayResultDto })
  @ApiOperation({ operationId: 'WebhooksController_replay', summary: 'G-P1-05 controlled replay: names the sender scope and up to 50 event ids; only DEAD rows of that scope are re-applied; audited with the reason' })
  replay(@CurrentUser() u: AuthUser, @Body() b: InboxReplayBody) { return this.svc.replay(u.sub, b); }
}
