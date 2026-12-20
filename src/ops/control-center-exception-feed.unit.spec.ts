import { ControlCenterExceptionFeedController } from './control-center-exception-feed.controller';
import { ControlCenterExceptionFeedService, EXCEPTION_FEED_ROLES } from './control-center-exception-feed.service';
import { EXCEPTION_FEED_FLAG, FEEDS } from './control-center-exception-map';
import { QUEUE_DEFS, canSeeQueue } from './ops-queue-board';
import { FLAG_CATALOGUE } from '../control-plane/flag-catalogue';
import { classifyAdminRoute } from '../auth/admin-route-classification';
import { domainForAdminRoute } from './admin-operation-inventory';
import { ROLES_KEY, type AuthUser } from '../common/auth';

const NOW = new Date('2026-12-16T10:00:00.000Z');
const user = (roles: string[]): AuthUser => ({ sub: 'u1', roles } as AuthUser);
const sla = (breached: number) => ({ state: breached ? 'BREACHED' : 'NO_SLA', breached, atRisk: 0, nextDueAt: null });

/** A board that reports every queue the caller can open with a breached SLA, so each visible queue yields an exception. */
function boardFor(roles: string[]) {
  const items = QUEUE_DEFS.filter((q) => canSeeQueue(roles, q)).map((q) => ({
    id: q.id, to: q.to, workspace: q.workspace, state: 'ok', count: 3, oldestAt: '2026-12-10T00:00:00.000Z', owner: q.owner ? { mine: 0, unassigned: 3 } : null,
    sla: sla(q.sla === 'NONE' ? 0 : 2), marketFilter: null,
  }));
  return { generatedAt: NOW.toISOString(), filters: {}, totals: {}, items };
}

function make(opts: { enabled: boolean }) {
  const board = { board: jest.fn(async (u: AuthUser) => boardFor(u.roles)) };
  const flags = { isEnabled: jest.fn(async () => opts.enabled) };
  const audit = jest.fn(async () => ({}));
  const prisma = { auditLog: { create: audit }, controlCenterExceptionRecord: { findMany: jest.fn(async () => []) } };
  const svc = new ControlCenterExceptionFeedService(board as never, flags as never, prisma as never);
  return { svc, board, flags, audit };
}

describe('exception feed wire (M-9)', () => {
  it('the flag is in the catalogue, launch-locked (OFF without gate evidence) and GLOBAL only', () => {
    const f = FLAG_CATALOGUE.find((x) => x.key === EXCEPTION_FEED_FLAG);
    expect(f).toBeDefined();
    expect(f).toMatchObject({ class: 'LAUNCH_LOCKED', launchLocked: true, scopes: ['GLOBAL'] });
  });

  it('route is a classified SHARED admin route (policy stated) in the reporting domain, and @Roles equals the union of the feed roles', () => {
    const r = 'admin/internal/control-center/exceptions/feed';
    expect(classifyAdminRoute(r)).toMatchObject({ class: 'SHARED', policy: expect.stringMatching(/queue visibility/) });
    expect(domainForAdminRoute(r)).toBe('reporting');
    expect(Reflect.getMetadata(ROLES_KEY, ControlCenterExceptionFeedController.prototype.feed)).toEqual([...EXCEPTION_FEED_ROLES]);
    expect([...EXCEPTION_FEED_ROLES].sort()).toEqual([...new Set(Object.values(FEEDS).flatMap((x) => x.roles))].sort());
    for (const bad of ['support', 'sales', 'marketing', 'kiorly_support']) expect(EXCEPTION_FEED_ROLES).not.toContain(bad);
  });

  it('flag OFF: status DISABLED, no items, the board is never read, nothing audited', async () => {
    const { svc, board, audit } = make({ enabled: false });
    const out = await svc.feed(user(['platform_owner']), {}, NOW);
    expect(out).toMatchObject({ status: 'DISABLED', items: [], automaticActions: false });
    expect(board.board).not.toHaveBeenCalled();
    expect(audit).not.toHaveBeenCalled();
  });

  it('flag ON: ranked top-N, advisory only, audited, and every item belongs to a queue the caller can open', async () => {
    const { svc, audit } = make({ enabled: true });
    const roles = ['business_super_admin'];
    const out = await svc.feed(user(roles), { feed: 'business_leadership', limit: '2' }, NOW);
    expect(out.status).not.toBe('DISABLED');
    expect(out.items.length).toBeLessThanOrEqual(2);
    expect(out.limit).toBe(2);
    expect(out.truncated).toBe(out.totals.open > 2);
    out.items.forEach((it, i) => {
      expect(it.rank).toBe(i + 1);
      expect(it.automaticAction).toBe(false);
      const q = QUEUE_DEFS.find((d) => d.id === it.queueId)!;
      expect(canSeeQueue(roles, q)).toBe(true);
      expect(it.recordId).toBeNull(); // stateless: no lifecycle record is created by a read
    });
    expect(audit).toHaveBeenCalledTimes(1);
  });

  it('a caller without the feed role is refused (403), an unknown feed or bad limit is a 400, and no default feed means 403', async () => {
    const { svc } = make({ enabled: true });
    await expect(svc.feed(user(['support']), {}, NOW)).rejects.toMatchObject({ status: 403 });
    await expect(svc.feed(user(['business_super_admin']), { feed: 'finance' }, NOW)).rejects.toMatchObject({ status: 403 });
    await expect(svc.feed(user(['business_super_admin']), { feed: 'nope' }, NOW)).rejects.toMatchObject({ status: 400 });
    for (const limit of ['0', '21', 'x', '1.5']) await expect(svc.feed(user(['business_super_admin']), { limit }, NOW)).rejects.toMatchObject({ status: 400 });
  });

  it('a finance caller sees only FINANCIAL-kind queues (the resolution queue), never operations queues', async () => {
    const { svc } = make({ enabled: true });
    const out = await svc.feed(user(['finance']), { feed: 'finance' }, NOW);
    for (const it of out.items) expect(it.queueId).toBe('resolution');
  });

  it('the default feed is the first non-regional feed the caller holds', () => {
    const { svc } = make({ enabled: true });
    expect(svc.defaultFeed({ roles: ['platform_owner'] })).toBe('platform_owner');
    expect(svc.defaultFeed({ roles: ['business_super_admin'] })).toBe('business_leadership');
    expect(svc.defaultFeed({ roles: ['ops_admin'] })).toBe('operations');
    expect(svc.defaultFeed({ roles: ['support'] })).toBeNull();
  });
});
