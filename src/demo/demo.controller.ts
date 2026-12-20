import { Controller, Get, HttpCode, Post } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Public } from '../common/auth';
import { notFound } from '../common/errors';
import { DemoJourney, demoRoutesEnabled } from './demo-journey';

/** Investor-demo journey and reset. 404 unless KIORLY_DEPLOYMENT_MODE=INVESTOR_DEMO. In-memory, synthetic, no provider and no database access. */
@ApiExcludeController()
@Public()
@Controller('demo')
export class DemoController {
  private readonly journey = new DemoJourney();
  private guard() { if (!demoRoutesEnabled()) throw notFound('NOT_FOUND', 'Not found'); }
  @Get('journey') get() { this.guard(); return this.journey.state(); }
  @Post('journey/advance') @HttpCode(200) advance() { this.guard(); return this.journey.advance(); }
  @Post('reset') @HttpCode(200) reset() { this.guard(); return this.journey.reset(); }
}
