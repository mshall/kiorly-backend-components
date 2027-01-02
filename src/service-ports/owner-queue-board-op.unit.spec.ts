/**
 * Q-139 group 9 (ops queue-board) — dedicated owner op `owner-read-platform.opsQueueBoard` (ruling 20260101T0926Z; Q-1139 follow-ups).
 * Synthetic values and in-memory delegates only: no database, no network, no flag flip on any environment, no deploy.
 * Checklist: closed input; owner role re-check; owner parseFilters + owner clock; seat market scope reaches the owner; single owner audit row;
 * strict projection (routes pinned to QUEUE_DEFS); default OFF = today's controller path byte for byte; remote fail-closed 503 with no local
 * fallback; `retries: 0` so one call = one owner invocation over HttpPortTransport; existing signed service-to-service auth only.
 */
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { PORT_DEFS } from '../common/ports/port-definitions';
import {
  OWNER_BOARD_BASE_ROLES, OWNER_BOARD_ERROR, OWNER_BOARD_OP, OWNER_BOARD_PORT, OWNER_BOARD_QUEUE_IDS, OWNER_BOARD_ROUTES,
  OwnerBoardInputError, OwnerBoardUnavailableError, assertOwnerBoardInput, assertOwnerBoardResult, ownerBoardRemoteMode,
} from '../common/ports/owner-board-port';
import { PortRegistry } from './port-registry';
import { OpsQueueBoardPortWiring } from '../ops/ops-queue-board-port-wiring';
import { OpsQueueBoardService } from '../ops/ops-queue-board.service';
import { QUEUE_DEFS, QUEUE_IDS } from '../ops/ops-queue-board';
import { OwnerQueueBoardReads, ownerQueueBoardApiError } from '../ops/owner-queue-board-reads';
import { ApiError } from '../common/errors';
import type { AuthUser } from '../common/auth';
import { zoneReadsOver } from '../prisma/zone-reads.test-support';
import {
  HttpPortTransport, MemoryPortStateStore, OwnerPortRemote, PORT_PATH_PREFIX, PortServerController, signPortRequest,
} from './service-ports-public';

const SERVE = 'SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE';
const REMOTE = 'SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE';
const MARKETS = 'CONTROL_CENTER_MARKETS';
const NOW = new Date('2027-01-01T09:00:00.000Z');
const supportItem = {
  id: 'support', to: '/control-center/support', workspace: 'global', state: 'ok', count: 2, oldestAt: null,
  owner: { mine: 1, unassigned: 1 }, sla: { state: 'NO_SLA', breached: 0, atRisk: 0, nextDueAt: null }, marketFilter: null,
};
const safetyItem = {
  id: 'safety', to: '/safety', workspace: 'marketplace', state: 'unavailable', count: null, oldestAt: null,
  owner: null, sla: { state: 'NO_SLA', breached: 0, atRisk: 0, nextDueAt: null }, marketFilter: 'not_supported',
};
const boardSample = {
  generatedAt: NOW.toISOString(), filters: {},
  totals: { open: 2, breached: 0, atRisk: 0, mine: 1, unassigned: 1, unavailable: 1 },
  items: [supportItem, safetyItem],
};
const user = (roles: string[], sub = 'u_1', assignments?: AuthUser['assignments']): AuthUser => ({ sub, roles, ...(assignments ? { assignments } : {}) });
/** A stored seat bound to EG only; with CONTROL_CENTER_MARKETS=EG,AE the flat super_admin role alone would allow AE too. */
const SEAT_EG = { role: 'super_admin', productScope: 'global', countries: ['EG'], verticals: ['*'], effectiveFrom: '2026-12-01T00:00:00.000Z', status: 'ACTIVE' };

const rejection = async (p: Promise<unknown>): Promise<any> => { try { await p; } catch (e) { return e; } throw new Error('expected the promise to reject'); };
const withMarkets = async <T>(mk: string, fn: () => Promise<T>): Promise<T> => {
  const prev = process.env[MARKETS];
  process.env[MARKETS] = mk;
  try { return await fn(); } finally { if (prev === undefined) delete process.env[MARKETS]; else process.env[MARKETS] = prev; }
};

/** In-memory Prisma shaped like the queue-board unit harness: counts/first rows per model + one audit sink. */
function fakePrisma() {
  const audits: any[] = [];
  const now = NOW.getTime();
  const model = (_name: string, rows: Record<string, unknown>[] = []) => ({
    count: async () => rows.length,
    findFirst: async () => rows[0] ?? null,
    findMany: async () => rows,
  });
  const prisma = {
    partnerConnection: model('partnerConnection', [{ createdAt: new Date(now - 86_400_000) }]),
    flagChangeRequest: model('flagChangeRequest'), outboxEvent: model('outboxEvent'), labResultHold: model('labResultHold'),
    lead: model('lead', [{ createdAt: new Date(now - 3_600_000) }]),
    controlCenterSupportTicket: model('controlCenterSupportTicket', [{ createdAt: new Date(now - 7_200_000), priority: 'NORMAL' }]),
    safetyAlert: model('safetyAlert', [{ raisedAt: new Date(now - 120_000), deliverWithinSeconds: 60, deliveredAt: null }]),
    resolutionCase: model('resolutionCase', [{ createdAt: new Date(now - 3_600_000), ackDueAt: new Date(now + 10 * 60_000), resolveDueAt: new Date(now + 86_400_000), acknowledgedAt: null }]),
    identityProposal: model('identityProposal'), identityDispute: model('identityDispute'), identityDuplicateCandidate: model('identityDuplicateCandidate'), identityCredential: model('identityCredential'),
    auditLog: { create: async (a: any) => { audits.push(a); return a; } },
  };
  return { prisma, audits };
}
const flagsOn = { isEnabled: async () => true };

/** Registers the ops-side OpsQueueBoardPortWiring with the platform serve flag set (afterEach clears it); the handler re-checks it per call. */
function harness(board: unknown, serve: string | null = 'true') {
  if (serve === null) delete process.env[SERVE]; else process.env[SERVE] = serve;
  const registry = new PortRegistry();
  const moduleRef = { get: (token: unknown) => { if (token === PortRegistry) return registry; throw new Error('not provided'); } };
  new OpsQueueBoardPortWiring(moduleRef as never, board as never).onModuleInit();
  return { registry, call: (i: unknown) => Promise.resolve(registry.get('owner-read-platform' as never, 'opsQueueBoard' as never)(i as never, {} as never)) };
}

beforeEach(() => { jest.useFakeTimers(); jest.setSystemTime(NOW); });
afterEach(() => { jest.useRealTimers(); delete process.env[SERVE]; delete process.env[REMOTE]; });

describe('Q-139 group 9: declaration and closed input contract', () => {
  it('declares ONE dedicated non-mutating opsQueueBoard op (10000 ms, retries 0) on owner-read-platform, pins routes to QUEUE_DEFS, and does NOT widen dashboardRead', () => {
    const port = PORT_DEFS['owner-read-platform'];
    expect(port.callee).toBe('SHARED');
    const ops = port.ops as unknown as Record<string, Record<string, unknown>>;
    expect(ops.opsQueueBoard).toEqual({ mutating: false, timeoutMs: 10000, retries: 0 });
    expect(ops.opsQueueBoard.durable).toBeUndefined();
    expect(ops.dashboardRead).toEqual({ mutating: false, timeoutMs: 5000 });
    expect(ops.zoneRead).toBeDefined();
    expect(OWNER_BOARD_PORT).toBe('owner-read-platform');
    expect(OWNER_BOARD_OP).toBe('opsQueueBoard');
    expect([...OWNER_BOARD_QUEUE_IDS].sort()).toEqual([...QUEUE_IDS].sort());
    expect(OWNER_BOARD_ROUTES).toEqual(Object.fromEntries(QUEUE_DEFS.map((q) => [q.id, q.to])));
    expect([...OWNER_BOARD_BASE_ROLES].sort()).toEqual(['finance', 'ops_admin', 'support']);
  });

  it('OpsModule declares the ops-side wiring provider and the client factory with the optional OwnerPortRemote token', async () => {
    const { OpsModule } = await import('../ops/ops.module');
    const meta = Reflect.getMetadata('providers', OpsModule) as Array<unknown>;
    expect(meta).toContain(OpsQueueBoardPortWiring);
    const def = meta.find((p) => typeof p === 'object' && p !== null && (p as { provide?: unknown }).provide === OwnerQueueBoardReads) as { inject?: unknown } | undefined;
    expect(def).toBeDefined();
    expect(def?.inject).toEqual([OpsQueueBoardService, { token: OwnerPortRemote, optional: true }]);
  });

  it('accepts a closed valid input with RoleAssignment-shaped assignments (Dates normalized to ISO) and copies arrays', () => {
    const valid = {
      caller: { sub: 'u_1', roles: ['support'], assignments: [{ id: 'seat_1', role: 'support', productScope: 'global', countries: ['EG'], verticals: ['*'], effectiveFrom: new Date('2026-12-01T00:00:00.000Z'), approvalRequired: null, approvalRef: null, grantedBy: 'admin-1', source: 'claim', status: 'ACTIVE' }] },
      filters: { workspace: 'marketplace', owner: 'mine' },
    };
    const out = assertOwnerBoardInput(valid);
    expect(out.caller.sub).toBe('u_1');
    expect(out.caller.assignments?.[0].effectiveFrom).toBe('2026-12-01T00:00:00.000Z');
    expect(out.caller.assignments?.[0]).toMatchObject({ id: 'seat_1', role: 'support', grantedBy: 'admin-1', source: 'claim', status: 'ACTIVE', approvalRef: null });
    expect(out.filters).toEqual({ workspace: 'marketplace', owner: 'mine' });
    out.caller.roles.push('mutated');
    expect(valid.caller.roles).toEqual(['support']);
  });

  it('refuses every unknown/extra key and malformed shape with a fixed non-echoing 400', () => {
    const good = { caller: { sub: 'u_1', roles: ['support'] }, filters: {} };
    expect(() => assertOwnerBoardInput(good)).not.toThrow();
    const bad: unknown[] = [
      {}, null, [], { caller: good.caller }, { filters: {} }, { ...good, extra: 1 },
      { caller: { ...good.caller, extra: 1 }, filters: {} },
      { caller: { sub: '', roles: [] }, filters: {} }, { caller: { sub: 'x'.repeat(201), roles: [] }, filters: {} },
      { caller: { sub: 'u_1', roles: 'support' }, filters: {} }, { caller: { sub: 'u_1', roles: ['r'.repeat(65)] }, filters: {} },
      { caller: { sub: 'u_1', roles: ['support'] }, filters: { unknown: 'x' } }, { caller: { sub: 'u_1', roles: ['support'] }, filters: { workspace: 1 } },
      { caller: { sub: 'u_1', roles: ['support'] }, filters: { workspace: 'x'.repeat(65) } },
      { caller: { sub: 'u_1', roles: [], assignments: [{ role: 'r' }] }, filters: {} },
      { caller: { sub: 'u_1', roles: [], assignments: [{ role: 'r', productScope: 'global', countries: [], verticals: [], bogus: 1 }] }, filters: {} },
      { caller: { sub: 'u_1', roles: [], assignments: 'x' }, filters: {} },
    ];
    for (const b of bad) {
      let err: unknown;
      try { assertOwnerBoardInput(b); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(OwnerBoardInputError);
      expect((err as OwnerBoardInputError).status).toBe(400);
      expect((err as OwnerBoardInputError).code).toBe('OWNER_BOARD_BAD_INPUT');
      expect((err as Error).message).toBe('Owner board query is invalid');
    }
  });

  it('strictly projects a valid board answer: closed objects, known ids, the queue\'s own route, enums and counts only (503 otherwise)', () => {
    const ok = assertOwnerBoardResult(boardSample);
    expect(ok).toEqual(boardSample);
    expect(ok.items[1].count).toBeNull();
    const withPriority = { ...boardSample, items: [{ ...supportItem, highPriority: 3 }] };
    expect(assertOwnerBoardResult(withPriority).items[0].highPriority).toBe(3);
    const bad: unknown[] = [
      null, { ...boardSample, extra: 1 }, { ...boardSample, generatedAt: 'yesterday' }, { ...boardSample, filters: { workspace: 'moon' } },
      { ...boardSample, filters: { extra: 'x' } }, { ...boardSample, totals: { ...boardSample.totals, open: -1 } },
      { ...boardSample, totals: { ...boardSample.totals, extra: 1 } }, { ...boardSample, items: [{ ...supportItem, extra: 1 }] },
      { ...boardSample, items: [{ ...supportItem, id: 'unknownQueue' }] }, { ...boardSample, items: [{ ...supportItem, to: '/x free text' }] },
      { ...boardSample, items: [{ ...supportItem, to: '/flags' }] }, // Q-1139 N7: route-shaped but not the queue's own route
      { ...boardSample, items: [{ ...supportItem, state: 'weird' }] }, { ...boardSample, items: [{ ...supportItem, count: 1.5 }] },
      { ...boardSample, items: [{ ...supportItem, oldestAt: 'soon' }] }, { ...boardSample, items: [{ ...supportItem, owner: { mine: 1 } }] },
      { ...boardSample, items: [{ ...supportItem, owner: { mine: 1, unassigned: 1, extra: 1 } }] },
      { ...boardSample, items: [{ ...supportItem, sla: { state: 'ON_TRACK', breached: 0, atRisk: 0, nextDueAt: null, extra: 1 } }] },
      { ...boardSample, items: [{ ...supportItem, sla: { state: 'OK', breached: 0, atRisk: 0, nextDueAt: null } }] },
      { ...boardSample, items: [{ ...supportItem, marketFilter: 'free text' }] }, { ...boardSample, items: [supportItem, supportItem] },
    ];
    for (const b of bad) {
      let err: unknown;
      try { assertOwnerBoardResult(b); } catch (e) { err = e; }
      expect(err).toBeInstanceOf(OwnerBoardUnavailableError);
      expect((err as OwnerBoardUnavailableError).status).toBe(503);
    }
  });
});

describe('Q-139 group 9: owner handler (role re-check, owner parseFilters/clock, seat scope, single audit row, strict answer)', () => {
  it('registers nothing while the platform serve flag is OFF (default)', () => {
    const { registry } = harness({ board: async () => boardSample }, null);
    expect(() => registry.get('owner-read-platform' as never, 'opsQueueBoard' as never)).toThrow();
    const off = harness({ board: async () => boardSample }, 'false');
    expect(() => off.registry.get('owner-read-platform' as never, 'opsQueueBoard' as never)).toThrow();
    // Served but no port registry mounted (monolith, no ServicePortsModule): the wiring stays quiet and registers nothing.
    const prev = process.env[SERVE]; process.env[SERVE] = 'true';
    const noRegistry = { get: () => { throw new Error('no port registry'); } };
    expect(() => new OpsQueueBoardPortWiring(noRegistry as never, undefined).onModuleInit()).not.toThrow();
    if (prev === undefined) delete process.env[SERVE]; else process.env[SERVE] = prev;
  });

  it('re-checks the serve flag on every call: SERVE off after registration answers 404 PORT_NOT_SERVED', async () => {
    const board = { board: jest.fn(async () => boardSample) };
    const { call } = harness(board);
    delete process.env[SERVE];
    try { await expect(call({ caller: { sub: 'u_1', roles: ['support'] }, filters: {} })).rejects.toMatchObject({ status: 404, code: 'PORT_NOT_SERVED' }); } finally { process.env[SERVE] = 'true'; }
    expect(board.board).not.toHaveBeenCalled();
  });

  it('refuses a caller with none of the controller roles (403 OWNER_BOARD_FORBIDDEN_ROLE), before parsing or reading', async () => {
    const board = { board: jest.fn(async () => boardSample) };
    const { call } = harness(board);
    for (const roles of [['patient'], ['marketing'], [], ['identity_org_steward']]) {
      await expect(call({ caller: { sub: 'u_1', roles }, filters: {} })).rejects.toMatchObject({ status: 403, code: 'OWNER_BOARD_FORBIDDEN_ROLE' });
    }
    expect(board.board).not.toHaveBeenCalled();
  });

  it('lets each controller role through, runs parseFilters on the owner and passes the owner clock', async () => {
    for (const role of ['super_admin', 'ops_admin', 'finance', 'support']) {
      const board = { board: jest.fn(async () => boardSample) };
      const { call } = harness(board);
      await call({ caller: { sub: 'u_9', roles: [role] }, filters: { workspace: 'global', owner: 'mine' } });
      expect(board.board).toHaveBeenCalledTimes(1);
      const [u, f, now] = board.board.mock.calls[0] as any[];
      expect(u).toEqual({ sub: 'u_9', roles: [role] });
      expect(f).toEqual({ workspace: 'global', owner: 'mine' });
      expect(now).toBeInstanceOf(Date);
      expect((now as Date).getTime()).toBe(NOW.getTime());
    }
  });

  it('Q-1139 R3: the caller seat reaches owner parseFilters and the board user — a seat limited to EG asking AE is 403 FORBIDDEN_COUNTRY, asking EG passes the seat to board()', async () => {
    await withMarkets('EG,AE', async () => {
      const board = { board: jest.fn(async () => boardSample) };
      const { call } = harness(board);
      const caller = { sub: 'u_1', roles: ['super_admin'], assignments: [SEAT_EG] };
      await expect(call({ caller, filters: { market: 'AE' } })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN_COUNTRY' });
      expect(board.board).not.toHaveBeenCalled();
      await call({ caller, filters: { market: 'EG' } });
      expect(board.board).toHaveBeenCalledTimes(1);
      const [u, f] = board.board.mock.calls[0] as any[];
      expect(f).toEqual({ market: 'EG' });
      expect(u.assignments).toEqual([SEAT_EG]);
    });
  });

  it('owner parseFilters refuses an unknown filter value (400 FILTER_INVALID) and a market outside the principal allow-list (403 FORBIDDEN_COUNTRY)', async () => {
    const board = { board: jest.fn(async () => boardSample) };
    const { call } = harness(board);
    await expect(call({ caller: { sub: 'u_1', roles: ['support'] }, filters: { workspace: 'nowhere' } })).rejects.toMatchObject({ status: 400, code: 'FILTER_INVALID' });
    await expect(call({ caller: { sub: 'u_1', roles: ['support'] }, filters: { owner: 'everyone' } })).rejects.toMatchObject({ status: 400, code: 'FILTER_INVALID' });
    await expect(call({ caller: { sub: 'u_1', roles: ['support'] }, filters: { sla: 'late' } })).rejects.toMatchObject({ status: 400, code: 'FILTER_INVALID' });
    await expect(call({ caller: { sub: 'u_1', roles: ['support'] }, filters: { market: 'XX' } })).rejects.toMatchObject({ status: 403, code: 'FORBIDDEN_COUNTRY' });
    expect(board.board).not.toHaveBeenCalled();
  });

  it('runs the real OpsQueueBoardService: exactly ONE internal.queue_board_viewed audit row on the owner and a projected answer', async () => {
    const p = fakePrisma();
    const real = new OpsQueueBoardService(p.prisma as never, flagsOn as never, zoneReadsOver(p.prisma));
    const { call } = harness(real);
    const out = (await call({ caller: { sub: 'u_1', roles: ['support'] }, filters: {} })) as any;
    expect(p.audits).toHaveLength(1);
    expect(p.audits[0].data.action).toBe('internal.queue_board_viewed');
    expect(p.audits[0].data.actor).toBe('u_1');
    expect(out.generatedAt).toBe(NOW.toISOString());
    expect(out.items.map((i: any) => i.id).sort()).toEqual(['resolution', 'support']);
    expect(Object.keys(out).sort()).toEqual(['filters', 'generatedAt', 'items', 'totals']);
    for (const k of Object.keys(out.items[0]).sort()) expect(['id', 'to', 'workspace', 'state', 'count', 'oldestAt', 'owner', 'sla', 'highPriority', 'marketFilter']).toContain(k);
    expect(out.totals.open).toBeGreaterThanOrEqual(0);
  });

  it('fails closed 503 on a malformed owner answer, a throwing board, or a missing board binding', async () => {
    const malformed = harness({ board: async () => ({ ...boardSample, extra: 1 }) });
    await expect(malformed.call({ caller: { sub: 'u_1', roles: ['support'] }, filters: {} })).rejects.toMatchObject({ status: 503, code: 'OWNER_BOARD_UNAVAILABLE' });
    const wrongRoute = harness({ board: async () => ({ ...boardSample, items: [{ ...supportItem, to: '/flags' }] }) });
    await expect(wrongRoute.call({ caller: { sub: 'u_1', roles: ['support'] }, filters: {} })).rejects.toMatchObject({ status: 503, code: 'OWNER_BOARD_UNAVAILABLE' });
    const boom = harness({ board: async () => { throw new Error('audit down'); } });
    await expect(boom.call({ caller: { sub: 'u_1', roles: ['support'] }, filters: {} })).rejects.toMatchObject({ status: 503, code: 'OWNER_BOARD_UNAVAILABLE' });
    const missing = harness(undefined);
    await expect(missing.call({ caller: { sub: 'u_1', roles: ['support'] }, filters: {} })).rejects.toMatchObject({ status: 503, code: 'OWNER_BINDING_UNAVAILABLE' });
  });

  it('refuses malformed wire input 400 OWNER_BOARD_BAD_INPUT before role or board', async () => {
    const board = { board: jest.fn(async () => boardSample) };
    const { call } = harness(board);
    await expect(call({ caller: { sub: 'u_1', roles: ['support'] }, filters: {}, extra: 1 })).rejects.toMatchObject({ status: 400, code: 'OWNER_BOARD_BAD_INPUT' });
    await expect(call({ caller: { sub: 'u_1', roles: ['support'] }, filters: { nope: 'x' } })).rejects.toMatchObject({ status: 400, code: 'OWNER_BOARD_BAD_INPUT' });
    expect(board.board).not.toHaveBeenCalled();
  });
});

describe('Q-139 group 9: signed service-to-service HTTP round-trip (existing owner-port authentication, no invented header) + retries: 0', () => {
  const SECRET = randomBytes(24).toString('hex');
  const path = `${PORT_PATH_PREFIX}/owner-read-platform/opsQueueBoard`;
  const KEYS = ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_ALLOWED_CALLERS', 'SEPARATION_PEER_SHARED_URL', 'SEPARATION_PORT_CALLER', 'KIORLY_PORT_TRANSPORT', MARKETS, SERVE, REMOTE];
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => {
    for (const k of KEYS) saved[k] = process.env[k];
    process.env.SEPARATION_PORT_SECRET = SECRET;
    process.env.SEPARATION_PORT_ALLOWED_CALLERS = 'marketplace';
    process.env.SEPARATION_PEER_SHARED_URL = 'http://owner.synthetic.test';
    process.env.SEPARATION_PORT_CALLER = 'marketplace';
    delete process.env.KIORLY_PORT_TRANSPORT;
  });
  afterAll(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });

  const post = async (ctl: PortServerController, body: Record<string, unknown>, caller = 'marketplace', secret = SECRET) => {
    const raw = JSON.stringify(body);
    const s = signPortRequest({ caller, secret, method: 'POST', path, body: raw });
    let status = 0; let out: any;
    const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
    await ctl.handle('owner-read-platform', 'opsQueueBoard', { rawBody: Buffer.from(raw), headers: { ...Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])) }, body } as never, res as never);
    return { status, out };
  };

  /** HttpPortTransport over the real controller; transport default retries is 2 on purpose (the op pins 0). */
  const transportRig = (ctl: PortServerController, afterHandle?: () => void) => {
    let fetches = 0;
    const fetchImpl = (async (url: string, init: any) => {
      fetches += 1;
      const parts = new URL(String(url)).pathname.split('/');
      const [, port, op] = parts.slice(4);
      const raw = String(init.body ?? '');
      let status = 0; let out: unknown; const resHeaders: Record<string, string> = {};
      const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; return res; }, setHeader(k: string, v: string) { resHeaders[k.toLowerCase()] = v; } };
      const headers = Object.fromEntries(Object.entries(init.headers as Record<string, string>).map(([k, v]) => [k.toLowerCase(), v]));
      await ctl.handle(port, op, { rawBody: Buffer.from(raw), headers, body: JSON.parse(raw || '{}') }, res);
      if (afterHandle) afterHandle();
      return { status, text: async () => JSON.stringify(out ?? null), headers: { get: (k: string) => resHeaders[k.toLowerCase()] ?? null } };
    }) as unknown as typeof fetch;
    const env = { ...process.env };
    const transport = new HttpPortTransport({ env, fetchImpl, retries: 2, retryBudget: false, sleep: async () => {} });
    return { transport, fetches: () => fetches, env };
  };

  it('a valid signed call from an allow-listed caller answers 200 with the projected board and ONE owner audit row; a bad signature is 401 and a caller outside the allow-list is 403', async () => {
    const p = fakePrisma();
    const real = new OpsQueueBoardService(p.prisma as never, flagsOn as never, zoneReadsOver(p.prisma));
    const { registry } = harness(real);
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const input = { caller: { sub: 'u_1', roles: ['support'] }, filters: {} };
    const ok = await post(ctl, input);
    expect(ok.status).toBe(200);
    expect(ok.out.result.generatedAt).toBe(NOW.toISOString());
    expect(ok.out.result.items.map((i: any) => i.id).sort()).toEqual(['resolution', 'support']);
    expect(Object.keys(ok.out.result).sort()).toEqual(['filters', 'generatedAt', 'items', 'totals']);
    expect(p.audits).toHaveLength(1);
    expect(p.audits[0].data.action).toBe('internal.queue_board_viewed');
    const bad = await post(ctl, input, 'marketplace', 'x'.repeat(48));
    expect(bad.status).toBe(401);
    const other = await post(ctl, input, 'provider');
    expect(other.status).toBe(403);
    expect(other.out.code).toBe('CALLER_NOT_ALLOWED');
    expect(p.audits).toHaveLength(1);
  });

  it('over signed HTTP: malformed input is 400 OWNER_BOARD_BAD_INPUT, a role with no queue-board role is 403 OWNER_BOARD_FORBIDDEN_ROLE, and the board is never called', async () => {
    const board = { board: jest.fn(async () => boardSample) };
    const { registry } = harness(board);
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const bad = await post(ctl, { caller: { sub: 'u_1', roles: ['support'] }, filters: {}, extra: 1 });
    expect(bad.status).toBe(400);
    expect(bad.out.code).toBe('OWNER_BOARD_BAD_INPUT');
    const forbidden = await post(ctl, { caller: { sub: 'u_1', roles: ['patient'] }, filters: {} });
    expect(forbidden.status).toBe(403);
    expect(forbidden.out.code).toBe('OWNER_BOARD_FORBIDDEN_ROLE');
    expect(board.board).not.toHaveBeenCalled();
  });

  it('Q-1139 R3 over signed HTTP: a seat limited to EG asking AE is 403 FORBIDDEN_COUNTRY at the owner; asking EG is 200 with the seat passed to board(); the client remote path maps any owner refusal to a fail-closed 503 ApiError and never runs locally', async () => {
    await withMarkets('EG,AE', async () => {
      const board = { board: jest.fn(async () => boardSample) };
      const { registry } = harness(board);
      const ctl = new PortServerController(registry, new MemoryPortStateStore());
      const ask = (market: string) => ({ caller: { sub: 'u_1', roles: ['super_admin'], assignments: [SEAT_EG] }, filters: { market } });
      const denied = await post(ctl, ask('AE'));
      expect(denied.status).toBe(403);
      expect(denied.out.code).toBe('FORBIDDEN_COUNTRY');
      expect(board.board).not.toHaveBeenCalled();
      const ok = await post(ctl, ask('EG'));
      expect(ok.status).toBe(200);
      expect(board.board).toHaveBeenCalledTimes(1);
      expect((board.board.mock.calls[0] as any[])[0].assignments).toEqual([SEAT_EG]);

      const local = { board: jest.fn(async () => boardSample) };
      const rig = transportRig(ctl);
      const client = new OwnerQueueBoardReads({ board: local, remote: new OwnerPortRemote(rig.transport), env: { ...process.env, [REMOTE]: 'true' } });
      const e = await rejection(client.read(user(['super_admin'], 'u_2', [SEAT_EG] as never), { market: 'AE' }));
      expect(e).toBeInstanceOf(ApiError);
      expect(e.getStatus()).toBe(503);
      expect(e.code).toBe(OWNER_BOARD_ERROR.UNAVAILABLE);
      expect(local.board).not.toHaveBeenCalled();
    });
  });

  it('Q-1139 R1 (lost reply): HttpPortTransport makes ONE attempt and board() runs once even when the reply is lost after the owner completed — retries: 0 pinned on the op overrides the transport default (2)', async () => {
    const p = fakePrisma();
    const real = new OpsQueueBoardService(p.prisma as never, flagsOn as never, zoneReadsOver(p.prisma));
    const { registry } = harness(real);
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const rig = transportRig(ctl, () => { throw new Error('reply lost after the owner completed'); });
    let err: any;
    try { await rig.transport.call(PORT_DEFS['owner-read-platform'] as never, 'opsQueueBoard', { caller: { sub: 'u_1', roles: ['support'] }, filters: {} }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('PORT_NETWORK');
    expect(rig.fetches()).toBe(1);
    expect(p.audits).toHaveLength(1);
  });

  it('Q-1139 R1 (owner 503 after the board ran): ONE invocation and one attempt even though the owner answer failed after the audit row was written', async () => {
    const board = { board: jest.fn(async () => ({ ...boardSample, extra: 1 })) };
    const { registry } = harness(board);
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const rig = transportRig(ctl);
    let err: any;
    try { await rig.transport.call(PORT_DEFS['owner-read-platform'] as never, 'opsQueueBoard', { caller: { sub: 'u_1', roles: ['support'] }, filters: {} }); } catch (e) { err = e; }
    expect(err).toBeInstanceOf(Error);
    expect(err.code).toBe('PORT_5XX');
    expect(rig.fetches()).toBe(1);
    expect(board.board).toHaveBeenCalledTimes(1);
  });
});

describe('Q-139 group 9: client default OFF = today\'s controller path, REMOTE fail-closed 503 with no local fallback', () => {
  it('OFF (default) runs today\'s controller path byte for byte: raw query to parseFilters (unknown key, empty owner and repeated workspace ignored), owner clock, raw answer returned unchanged (no closed-input 400, no projection 503), remote never called', async () => {
    const rawBoardAnswer = { ...boardSample, items: [{ ...supportItem, extraTodayField: 'kept in OFF mode' }] };
    const local = { board: jest.fn(async () => rawBoardAnswer) };
    const remote = { call: jest.fn(async () => { throw new Error('must not be called'); }) };
    const c = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: {}, now: () => NOW });
    const out = await c.read(user(['support'], 'u_7'), { unknown: 'x', owner: '', workspace: ['global', 'business'], sla: 'breached' });
    expect(out).toBe(rawBoardAnswer);
    expect(local.board).toHaveBeenCalledTimes(1);
    const [u, f, now] = local.board.mock.calls[0] as any[];
    expect(u).toEqual({ sub: 'u_7', roles: ['support'] });
    expect(f).toEqual({ sla: 'breached' });
    expect((now as Date).getTime()).toBe(NOW.getTime());
    expect(remote.call).not.toHaveBeenCalled();
    expect(ownerBoardRemoteMode({})).toBe(false);
    expect(ownerBoardRemoteMode({ [REMOTE]: 'false' })).toBe(false);
  });

  it('Q-1139 R3 (OFF): the seat reaches parseFilters through the client — a seat limited to EG asking AE is 403 FORBIDDEN_COUNTRY; asking EG reaches board() with the seat', async () => {
    const local = { board: jest.fn(async () => boardSample) };
    const c = new OwnerQueueBoardReads({ board: local, env: { [MARKETS]: 'EG,AE' }, now: () => NOW });
    const u = user(['super_admin'], 'u_9', [SEAT_EG] as never);
    const denied = await rejection(c.read(u, { market: 'AE' }));
    expect(denied).toBeInstanceOf(ApiError);
    expect(denied.getStatus()).toBe(403);
    expect(denied.code).toBe('FORBIDDEN_COUNTRY');
    expect(local.board).not.toHaveBeenCalled();
    await c.read(u, { market: 'EG' });
    expect(local.board).toHaveBeenCalledTimes(1);
    const [sentUser, sentFilters] = local.board.mock.calls[0] as any[];
    expect(sentFilters).toEqual({ market: 'EG' });
    expect(sentUser.assignments).toEqual([SEAT_EG]);
  });

  it('REMOTE ON sends the closed input (including seat assignments) to owner-read-platform.opsQueueBoard, returns the projected answer and never calls the local board', async () => {
    const local = { board: jest.fn(async () => boardSample) };
    const remote = { call: jest.fn(async () => boardSample) };
    const c = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'true' }, now: () => NOW });
    const seat = [SEAT_EG];
    const out = await c.read(user(['super_admin'], 'u_2', seat as never), { workspace: 'marketplace', sla: 'breached' });
    expect(out).toEqual(boardSample);
    expect(remote.call).toHaveBeenCalledTimes(1);
    const [port, op, input] = remote.call.mock.calls[0] as any[];
    expect(port).toBe('owner-read-platform');
    expect(op).toBe('opsQueueBoard');
    expect(input).toEqual({ caller: { sub: 'u_2', roles: ['super_admin'], assignments: seat }, filters: { workspace: 'marketplace', sla: 'breached' } });
    expect(local.board).not.toHaveBeenCalled();
  });

  it('REMOTE ON: any port error, malformed answer or missing remote fails closed with a 503 ApiError and NO local fallback', async () => {
    const local = { board: jest.fn(async () => boardSample) };
    for (const remote of [
      { call: jest.fn(async () => { throw new Error('port down'); }) },
      { call: jest.fn(async () => ({ ...boardSample, extra: 'free text' })) },
      { call: jest.fn(async () => ({ ...boardSample, items: [{ ...supportItem, to: '/flags' }] })) },
      undefined,
    ]) {
      const c = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'true' }, now: () => NOW });
      const e = await rejection(c.read(user(['support']), {}));
      expect(e).toBeInstanceOf(ApiError);
      expect(e.getStatus()).toBe(503);
      expect(e.code).toBe(OWNER_BOARD_ERROR.UNAVAILABLE);
    }
    expect(local.board).not.toHaveBeenCalled();
  });

  it('invalid remote flag fails closed 503 ApiError before any call; malformed closed input is 400 ApiError before any call', async () => {
    const local = { board: jest.fn(async () => boardSample) };
    const remote = { call: jest.fn(async () => boardSample) };
    const badFlag = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'maybe' } });
    const e1 = await rejection(badFlag.read(user(['support']), {}));
    expect(e1).toBeInstanceOf(ApiError);
    expect(e1.getStatus()).toBe(503);
    expect(e1.code).toBe(OWNER_BOARD_ERROR.UNAVAILABLE);
    const badInput = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'true' } });
    const e2 = await rejection(badInput.read(user(['support']), { extra: 'x' }));
    expect(e2).toBeInstanceOf(ApiError);
    expect(e2.getStatus()).toBe(400);
    expect(e2.code).toBe(OWNER_BOARD_ERROR.BAD_INPUT);
    expect(local.board).not.toHaveBeenCalled();
    expect(remote.call).not.toHaveBeenCalled();
  });

  it('maps the typed errors to fixed ApiErrors (400 BAD_INPUT, 503 UNAVAILABLE)', () => {
    const a = ownerQueueBoardApiError(new OwnerBoardInputError()) as ApiError;
    expect(a).toBeInstanceOf(ApiError);
    expect(a.getStatus()).toBe(400);
    expect(a.code).toBe(OWNER_BOARD_ERROR.BAD_INPUT);
    const b = ownerQueueBoardApiError(new OwnerBoardUnavailableError()) as ApiError;
    expect(b).toBeInstanceOf(ApiError);
    expect(b.getStatus()).toBe(503);
    expect(b.code).toBe(OWNER_BOARD_ERROR.UNAVAILABLE);
    expect(ownerQueueBoardApiError(new Error('x'))).toBeInstanceOf(Error);
  });
});

describe('Q-1140 delta-review notes D1-D4 (Q-1138 follow-up, local only)', () => {
  it('D1: OFF parseFilters uses the injected env, not process.env (kills the surviving env mutant)', async () => {
    const prev = process.env[MARKETS];
    delete process.env[MARKETS];
    try {
      // Injected AE allows AE for a governance role even though process.env is unset (EG default).
      const local = { board: jest.fn(async () => boardSample) };
      const c = new OwnerQueueBoardReads({ board: local, env: { [MARKETS]: 'AE' }, now: () => NOW });
      await c.read(user(['super_admin']), { market: 'AE' });
      expect(local.board).toHaveBeenCalledTimes(1);
      expect((local.board.mock.calls[0] as any[])[1]).toEqual({ market: 'AE' });
      // Injected EG refuses AE even when process.env would allow it.
      process.env[MARKETS] = 'EG,AE';
      const local2 = { board: jest.fn(async () => boardSample) };
      const c2 = new OwnerQueueBoardReads({ board: local2, env: { [MARKETS]: 'EG' }, now: () => NOW });
      const denied = await rejection(c2.read(user(['super_admin']), { market: 'AE' }));
      expect(denied).toBeInstanceOf(ApiError);
      expect(denied.getStatus()).toBe(403);
      expect(denied.code).toBe('FORBIDDEN_COUNTRY');
      expect(local2.board).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env[MARKETS]; else process.env[MARKETS] = prev;
    }
  });

  it('D2: assignments: null means flat roles in BOTH modes (OFF keeps parseFilters parity; REMOTE omits assignments instead of 400)', async () => {
    const uNull = { sub: 'u_null', roles: ['super_admin'], assignments: null } as unknown as AuthUser;
    // OFF: today's parseFilters treats null as no seat -> flat-role market allow-list (CONTROL_CENTER_MARKETS=EG,AE -> AE allowed).
    const localOff = { board: jest.fn(async () => boardSample) };
    const off = new OwnerQueueBoardReads({ board: localOff, env: { [MARKETS]: 'EG,AE' }, now: () => NOW });
    await off.read(uNull, { market: 'AE' });
    expect(localOff.board).toHaveBeenCalledTimes(1);
    expect((localOff.board.mock.calls[0] as any[])[1]).toEqual({ market: 'AE' });
    // REMOTE: null is normalized to absent before the closed input (no 400); the wire caller has no assignments key.
    const local = { board: jest.fn(async () => boardSample) };
    const remote = { call: jest.fn(async () => boardSample) };
    const c = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'true' }, now: () => NOW });
    const out = await c.read(uNull, { market: 'AE' });
    expect(out).toEqual(boardSample);
    expect(remote.call).toHaveBeenCalledTimes(1);
    const input = (remote.call.mock.calls[0] as any[])[2];
    expect(input).toEqual({ caller: { sub: 'u_null', roles: ['super_admin'] }, filters: { market: 'AE' } });
    expect('assignments' in input.caller).toBe(false);
    expect(local.board).not.toHaveBeenCalled();
  });

  it('D3: OFF returns the raw owner answer unchanged (extra field kept, not projected); REMOTE rejects the same shape 503', async () => {
    const raw = { ...boardSample, items: [{ ...supportItem, extraTodayField: 'kept in OFF mode' }] };
    const off = new OwnerQueueBoardReads({ board: { board: async () => raw }, env: {}, now: () => NOW });
    expect(await off.read(user(['support']), {})).toBe(raw);
    const remote = new OwnerQueueBoardReads({ board: { board: async () => boardSample }, remote: { call: async () => raw } as never, env: { [REMOTE]: 'true' }, now: () => NOW });
    const e = await rejection(remote.read(user(['support']), {}));
    expect(e).toBeInstanceOf(ApiError);
    expect(e.getStatus()).toBe(503);
    expect(e.code).toBe(OWNER_BOARD_ERROR.UNAVAILABLE);
  });

  it('D4: without a market filter the seat does not narrow the board; filters stay {} and the seat still reaches board() (only a requested market is seat-scoped, parity with today\'s controller)', async () => {
    await withMarkets('EG,AE', async () => {
      const board = { board: jest.fn(async () => boardSample) };
      const { call } = harness(board);
      const caller = { sub: 'u_1', roles: ['super_admin'], assignments: [SEAT_EG] };
      await call({ caller, filters: {} });
      expect(board.board).toHaveBeenCalledTimes(1);
      const [u, f] = board.board.mock.calls[0] as any[];
      expect(f).toEqual({});
      expect(u.assignments).toEqual([SEAT_EG]);
      await call({ caller: { sub: 'u_2', roles: ['super_admin'] }, filters: {} });
      expect((board.board.mock.calls[1] as any[])[1]).toEqual({});
    });
  });
});

describe('Q-1152 INFO: explicit assignments: null on the wire is refused (the client only omits null)', () => {
  it('assertOwnerBoardInput and the owner handler refuse assignments: null with 400 OWNER_BOARD_BAD_INPUT; the board is never called', async () => {
    expect(() => assertOwnerBoardInput({ caller: { sub: 'u_1', roles: ['super_admin'], assignments: null }, filters: {} })).toThrow(OwnerBoardInputError);
    const board = { board: jest.fn(async () => boardSample) };
    const { call } = harness(board);
    await expect(call({ caller: { sub: 'u_1', roles: ['super_admin'], assignments: null }, filters: {} })).rejects.toMatchObject({ status: 400, code: OWNER_BOARD_ERROR.BAD_INPUT });
    expect(board.board).not.toHaveBeenCalled();
  });
});
