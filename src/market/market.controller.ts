import { Controller, Get, Inject, Optional, Query } from '@nestjs/common';
import { AVAILABILITY_DECISIONS, type AvailabilityDecisionsPort } from '../common/ports/availability.port';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { Public } from '../common/auth';
import { MarketService } from './market.service';
import { MarketDto } from './market.dto';
import { ApiOkResponse } from '@nestjs/swagger';

@ApiTags('market')
@Controller('markets')
export class MarketController {
  constructor(private readonly svc: MarketService, @Optional() @Inject(AVAILABILITY_DECISIONS) private readonly availability?: AvailabilityDecisionsPort) {}
  @Public() @Get() @ApiOperation({ summary: 'Markets (countries) that are LIVE; use for the sign-up country picker. ?all=true also lists gated markets with their state' })
  @ApiOkResponse({ type: MarketDto, isArray: true })
  async list(@Query('all') all?: string) {
    const rows = await this.svc.list();
    const shown = all === 'true' ? rows : rows.filter((r) => r.live);
    // every channel (web strip, mobile gate, SEO) reads the same availability decision next to the gate state; clients that predate the field keep using `live`
    return Promise.all(shown.map(async (r) => ({ ...r, ...(this.availability ? { availability: await this.availability.publicDecision(r.code).catch(() => undefined) } : {}) })));
  }
}
