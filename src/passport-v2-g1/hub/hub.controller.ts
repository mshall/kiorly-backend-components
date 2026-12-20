import { Body, Controller, Get, HttpCode, Param, Post, Query } from '@nestjs/common';
import { ApiOkResponse, ApiOperation, ApiTags } from '@nestjs/swagger';
import { IsIn, IsObject, IsOptional, IsString, MaxLength } from 'class-validator';
import { AuthUser, CurrentUser, OpsOnly, SuperAdminOnly } from '../../common/auth';
import { ApiError, forbidden } from '../../common/errors';
import { PassportSdkError } from '../sdk/errors';
import { HUB_EVENTS } from './hub-events';
import { passportV2HubOn, PASSPORT_V2_HUB_VAR } from './hub.flags';
import { PassportV2HubService } from './hub.service';

/** SDK errors keep their code and status on the wire. */
const mapped = async <T>(f: () => Promise<T>): Promise<T> => { try { return await f(); } catch (e) { if (e instanceof PassportSdkError) throw new ApiError(e.status, e.code, e.message, e.details ? { details: e.details } : {}); throw e; } };
const OBJ = { schema: { type: 'object', additionalProperties: true } } as const;
const on = () => { if (!passportV2HubOn()) throw forbidden('FEATURE_DISABLED', 'The Passport Messaging Hub events are not enabled in this environment', { key: PASSPORT_V2_HUB_VAR }); };
class PassportV2HubPublishBody { @IsString() @MaxLength(80) type!: string; @IsString() @MaxLength(32) producer!: string; @IsObject() payload!: Record<string, unknown>; @IsOptional() @IsString() @MaxLength(64) correlationId?: string }
class PassportV2HubReviewBody { @IsIn(['REPLAY', 'DISCARD']) action!: 'REPLAY' | 'DISCARD' }

/** Control Center surface for the Passport Messaging Hub events (V2 s21). TEST sink only: nothing here sends a real message. */
@ApiTags('passport-v2-hub')
@Controller('admin/passport-v2/hub')
export class PassportV2HubController {
  constructor(private readonly hub: PassportV2HubService) {}
  @OpsOnly() @Get('contracts') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'The canonical events with producers, schema version, purpose, dedupe fields, consumer and failure policy' })
  contracts() { on(); return { sink: 'TEST_SINK', events: HUB_EVENTS }; }
  @OpsOnly() @Get('events') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Recent Hub events by status (ids and codes only)' })
  async events(@Query('status') status?: string) { on(); return { items: await this.hub.list(status) }; }
  @OpsOnly() @Get('dead-letters') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Dead-letter queue awaiting review' })
  async dead() { on(); return { items: await this.hub.list('DEAD_LETTER') }; }
  @OpsOnly() @Get('cost') @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Notional cost attribution per producer, organisation and event type (test sink, no provider is charged)' })
  async cost() { on(); return { items: await this.hub.costByCentre() }; }
  @SuperAdminOnly() @Post('dead-letters/:id/review') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Replay or discard a dead letter. Replay is safe: consent and every delivery gate are rechecked and the sink is idempotent' })
  async review(@CurrentUser() u: AuthUser, @Param('id') id: string, @Body() b: PassportV2HubReviewBody) { on(); const r = await mapped(() => this.hub.review(id, u.sub, b.action)); return { id: r.id, status: r.status }; }
  @SuperAdminOnly() @Post('publish') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Publish a canonical event (TEST; producers inside the platform call the service directly)' })
  async publish(@Body() b: PassportV2HubPublishBody) { on(); return mapped(() => this.hub.publish(b.producer, b.type, b.payload, b.correlationId)); }
  @SuperAdminOnly() @Post('run') @HttpCode(200) @ApiOkResponse(OBJ) @ApiOperation({ summary: 'Run due deliveries now (TEST)' })
  async run() { on(); return this.hub.run(); }
}
