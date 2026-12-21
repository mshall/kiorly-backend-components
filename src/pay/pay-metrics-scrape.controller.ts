import { createHash, timingSafeEqual } from 'node:crypto';
import { Controller, Get, Header, Headers, Logger, Req } from '@nestjs/common';
import { ApiExcludeController } from '@nestjs/swagger';
import { Public } from '../common/auth';
import { ApiError, notFound } from '../common/errors';
import { PgRateLimiter, SlidingWindowLimiter, type RateLimiter } from '../common/rate-limit';
import { PrismaService } from '../prisma/prisma.service';
import { PayMetricsService } from './pay-metrics.service';

/** The only reference this route reads (strict `env:` grammar). WS4 delivers the value as key PAY_METRICS_TOKEN in the environment's `platform` secret bag. */
export const PAY_METRICS_TOKEN_REF = 'env:PAY_METRICS_TOKEN';
const MIN_LEN = 32;
/** A scraper reads once a minute; 60 per minute for the whole route leaves room for retries. Refused tokens: 10 per 10 minutes per client, then 429 before any check. */
export const SCRAPE_LIMITS = { perMinute: 60, failuresPer10Min: 10 } as const;

/** Resolves the scrape token; anything that is not a strict `env:NAME` reference, or a value shorter than 32 characters, counts as unset. */
export function payMetricsToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const m = /^env:([A-Z][A-Z0-9_]{1,127})$/.exec(PAY_METRICS_TOKEN_REF);
  const v = m ? env[m[1]!] : undefined;
  return v && v.length >= MIN_LEN ? v : null;
}
const digest = (s: string) => createHash('sha256').update(s, 'utf8').digest();

/** Pure decision: NOT_FOUND when no token is configured, UNAUTHORIZED unless the header is exactly `Bearer <token>` (constant-time on sha256 digests), else OK. */
export function scrapeDecision(authorization: string | undefined, token: string | null): 'NOT_FOUND' | 'UNAUTHORIZED' | 'OK' {
  if (!token) return 'NOT_FOUND';
  const m = /^Bearer ([^\s]{1,512})$/.exec(authorization ?? '');
  if (!m) return 'UNAUTHORIZED';
  return timingSafeEqual(digest(m[1]!), digest(token)) ? 'OK' : 'UNAUTHORIZED';
}

/**
 * WS4 machine scrape (founder approved, option A): the pay metrics snapshot for CloudWatch alarms, read with a token that opens this one GET and nothing else.
 * Unset token: 404 (the route does not exist). Missing or wrong: 401 with no detail, counted (the log never holds the token or the header).
 * Rate-limited on the shared Postgres limiter: per route and per client on refusals (only a hash of the client address is stored).
 * The body is PayMetricsService.prometheus() unchanged: aggregates only, no payment, patient or organisation identifier.
 */
@ApiExcludeController()
@Public()
@Controller('pay')
export class PayMetricsScrapeController {
  private readonly log = new Logger('pay-metrics-scrape');
  static refused = 0;
  readonly limiter: RateLimiter;
  constructor(private readonly metrics: PayMetricsService, prisma: PrismaService) {
    this.limiter = process.env.RATE_LIMIT_STORE === 'memory' ? new SlidingWindowLimiter() : new PgRateLimiter(prisma as never);
  }
  private limited(retryAfterSec: number): never { throw new ApiError(429, 'RATE_LIMITED', 'Too many requests, try again later', { retryAfterSec }); }

  @Get('metrics.prom') @Header('content-type', 'text/plain; version=0.0.4') @Header('cache-control', 'no-store')
  async scrape(@Headers('authorization') auth: string | undefined, @Req() req: { ip?: string }) {
    const token = payMetricsToken();
    if (!token) throw notFound('NOT_FOUND', 'Not found');
    const client = createHash('sha256').update(`pms:${req.ip ?? ''}`).digest('hex').slice(0, 32);
    const f = await this.limiter.blocked(`pms:fail:${client}`, SCRAPE_LIMITS.failuresPer10Min, 600_000);
    if (!f.ok) this.limited(f.retryAfterSec);
    const a = await this.limiter.hit('pms:all', SCRAPE_LIMITS.perMinute, 60_000);
    if (!a.ok) this.limited(a.retryAfterSec);
    if (scrapeDecision(auth, token) !== 'OK') {
      await this.limiter.hit(`pms:fail:${client}`, SCRAPE_LIMITS.failuresPer10Min, 600_000);
      PayMetricsScrapeController.refused++;
      this.log.warn(`metrics scrape refused (total ${PayMetricsScrapeController.refused})`);
      throw new ApiError(401, 'UNAUTHORIZED', 'Unauthorized');
    }
    return this.metrics.prometheus();
  }
}
