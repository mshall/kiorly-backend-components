import { Injectable } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { badRequest, forbidden } from '../common/errors';
import { FlagsService } from '../control-plane/control-plane-public';
import { PrismaService } from '../prisma/prisma.service';
import {
  EXCEPTION_FEED_FLAG, FEEDS, FEED_IDS, ExceptionLifecycle, buildFeed, factsFromBoard, type FeedId, type FeedResult, type QueueFact,
} from './control-center-exception-map';
import { parseFilters } from './ops-queue-board';
import { OpsQueueBoardService } from './ops-queue-board.service';
import { DurableFeedStore } from './control-center-exception-lifecycle.service';

/** Largest list the top-N view returns. Totals always cover the whole ranked feed; only `items` is cut. */
export const EXCEPTION_FEED_MAX_LIMIT = 20;
export const EXCEPTION_FEED_DEFAULT_LIMIT = 5;

/** Every role that opens at least one feed. Queue-level visibility (canSeeQueue) still applies on top, inside buildFeed. */
export const EXCEPTION_FEED_ROLES: readonly string[] = [...new Set(Object.values(FEEDS).flatMap((f) => f.roles))];

/**
 * Management by exception (M-2 adapter, wired by M-9). Facts come from the server-side Operations Center board; the lifecycle overlay (owner, state, dismissal,
 * awaiting verification) is read from the durable ControlCenterExceptionRecord table written by ControlCenterExceptionLifecycleService (WS-C). This read
 * creates nothing and triggers no automatic action. OFF unless the catalogue flag `control_center.exception_feed_v1` is effective (launch-locked, no gate recorded).
 */
@Injectable()
export class ControlCenterExceptionFeedService {
  constructor(
    private readonly board: OpsQueueBoardService,
    private readonly flags: FlagsService,
    private readonly prisma: PrismaService,
  ) {}

  /** First non-market feed the caller may open (FEED_IDS order), or null. */
  defaultFeed(u: Pick<AuthUser, 'roles'>): FeedId | null {
    return FEED_IDS.find((id) => !FEEDS[id].marketOnly && FEEDS[id].roles.some((r) => u.roles.includes(r))) ?? null;
  }

  async feed(u: AuthUser, q: Record<string, unknown>, now = new Date()): Promise<FeedResult & { limit: number; truncated: boolean }> {
    const rawFeed = typeof q.feed === 'string' && q.feed.trim() ? q.feed.trim() : undefined;
    if (rawFeed !== undefined && !(FEED_IDS as readonly string[]).includes(rawFeed)) throw badRequest('FILTER_INVALID', 'Unknown feed', { field: 'feed' });
    const feed = (rawFeed as FeedId | undefined) ?? this.defaultFeed(u);
    if (!feed) throw forbidden('FEED_FORBIDDEN', 'This feed is not available to the caller');
    const limit = typeof q.limit === 'string' && q.limit.trim() ? Number(q.limit) : EXCEPTION_FEED_DEFAULT_LIMIT;
    if (!Number.isInteger(limit) || limit < 1 || limit > EXCEPTION_FEED_MAX_LIMIT) throw badRequest('FILTER_INVALID', `limit must be 1..${EXCEPTION_FEED_MAX_LIMIT}`, { field: 'limit' });

    const store = new ExceptionLifecycle(() => now.toISOString()); // only used for the DISABLED branch, which never consults it
    const enabled = await this.flags.isEnabled(EXCEPTION_FEED_FLAG, { market: 'EG' });
    if (!enabled) {
      const off = buildFeed({ feed, viewer: u, batch: factsFromBoard({ generatedAt: now.toISOString(), items: [] }), store, now, enabled: false });
      return { ...off, limit, truncated: false };
    }
    // The regional feed is market-bound: parseFilters validates the market against the caller's seats (403 FORBIDDEN_COUNTRY otherwise).
    const filters = parseFilters(FEEDS[feed].marketOnly ? { market: q.market } : {}, u.roles, process.env, u.assignments);
    const board = await this.board.board(u, filters, now);
    const batch = factsFromBoard({ generatedAt: board.generatedAt, filters: board.filters, items: board.items as unknown as QueueFact[] });
    const durable = new DurableFeedStore(await this.prisma.controlCenterExceptionRecord.findMany({ where: { state: { not: 'VERIFIED' } } }) as never);
    const full = buildFeed({ feed, viewer: u, batch, store: durable, now, enabled: true });
    await this.prisma.auditLog.create({
      data: { actor: u.sub, action: 'internal.exception_feed_viewed', resource: 'control-center', metadata: { feed, status: full.status, open: full.totals.open, critical: full.totals.critical, roles: u.roles } as object },
    });
    return { ...full, items: full.items.slice(0, limit), limit, truncated: full.items.length > limit };
  }
}
