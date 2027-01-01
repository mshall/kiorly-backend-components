/**
 * Q-139 group 9 (ops queue-board) — dedicated owner op `owner-read-platform.opsQueueBoard` (ruling 20260101T0926Z).
 * Synthetic values and in-memory delegates only: no database, no network, no flag flip on any environment, no deploy.
 * Red-first checklist: closed input; owner role re-check; owner parseFilters + owner clock; single owner audit row; strict projection;
 * default OFF; remote fail-closed 503 with no local fallback.
 */
import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { MemoryPortStateStore, PORT_PATH_PREFIX, PortServerController, signPortRequest } from './service-ports-public';
import { PORT_DEFS } from '../common/ports/port-definitions';
import {
  OWNER_BOARD_BASE_ROLES, OWNER_BOARD_ERROR, OWNER_BOARD_OP, OWNER_BOARD_PORT, OWNER_BOARD_QUEUE_IDS,
  OwnerBoardInputError, OwnerBoardUnavailableError, assertOwnerBoardInput, assertOwnerBoardResult, ownerBoardRemoteMode,
} from '../common/ports/owner-board-port';
import { PortRegistry } from './port-registry';
import { PortError } from './port-contract';
import { OpsQueueBoardPortWiring } from '../ops/ops-queue-board-port-wiring';
import { OpsQueueBoardService } from '../ops/ops-queue-board.service';
import { QUEUE_IDS } from '../ops/ops-queue-board';
import { OwnerQueueBoardReads, ownerQueueBoardApiError } from '../ops/owner-queue-board-reads';
import { ApiError } from '../common/errors';
import type { AuthUser } from '../common/auth';
import { zoneReadsOver } from '../prisma/zone-reads.test-support';

const SERVE = 'SEPARATION_PORT_OWNER_READ_PLATFORM_SERVE';
const REMOTE = 'SEPARATION_PORT_OWNER_READ_PLATFORM_REMOTE';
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
  it('declares ONE dedicated non-mutating opsQueueBoard op on owner-read-platform (10000 ms) and does NOT widen dashboardRead', () => {
    const port = PORT_DEFS['owner-read-platform'];
    expect(port.callee).toBe('SHARED');
    const ops = port.ops as unknown as Record<string, Record<string, unknown>>;
    expect(ops.opsQueueBoard).toEqual({ mutating: false, timeoutMs: 10000 });
    expect(ops.opsQueueBoard.durable).toBeUndefined();
    expect(ops.dashboardRead).toEqual({ mutating: false, timeoutMs: 5000 });
    expect(ops.zoneRead).toBeDefined();
    expect(OWNER_BOARD_PORT).toBe('owner-read-platform');
    expect(OWNER_BOARD_OP).toBe('opsQueueBoard');
    expect([...OWNER_BOARD_QUEUE_IDS].sort()).toEqual([...QUEUE_IDS].sort());
    expect([...OWNER_BOARD_BASE_ROLES].sort()).toEqual(['finance', 'ops_admin', 'support']);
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

  it('strictly projects a valid board answer and refuses anything beyond numbers/timestamps/queue ids/enums/route path (503)', () => {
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
      { ...boardSample, items: [{ ...supportItem, state: 'weird' }] }, { ...boardSample, items: [{ ...supportItem, count: 1.5 }] },
      { ...boardSample, items: [{ ...supportItem, oldestAt: 'soon' }] }, { ...boardSample, items: [{ ...supportItem, owner: { mine: 1 } }] },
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

describe('Q-139 group 9: owner handler (role re-check, owner parseFilters/clock, single audit row, strict answer)', () => {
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

describe('Q-139 group 9: signed service-to-service HTTP round-trip (existing owner-port authentication, no invented header)', () => {
  const SECRET = randomBytes(24).toString('hex');
  const path = `${PORT_PATH_PREFIX}/owner-read-platform/opsQueueBoard`;
  const KEYS = ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_ALLOWED_CALLERS', SERVE, REMOTE];
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of KEYS) saved[k] = process.env[k]; process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_ALLOWED_CALLERS = 'marketplace'; });
  afterAll(() => { for (const k of KEYS) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; } });
  const post = async (ctl: PortServerController, body: Record<string, unknown>, caller = 'marketplace', secret = SECRET) => {
    const raw = JSON.stringify(body);
    const s = signPortRequest({ caller, secret, method: 'POST', path, body: raw });
    let status = 0; let out: any;
    const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
    await ctl.handle('owner-read-platform', 'opsQueueBoard', { rawBody: Buffer.from(raw), headers: { ...Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])) }, body } as never, res as never);
    return { status, out };
  };

  it('a valid signed call from an allow-listed caller answers 200 with the projected board and ONE owner audit row; a bad signature is 401 and a caller outside the allow-list is 403 (no header invented)', async () => {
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
});

describe('Q-139 group 9: client default OFF local, remote fail-closed 503 with no local fallback', () => {
  it('OFF (default) runs the existing local board exactly (parseFilters then board with an injectable clock), remote never called', async () => {
    const local = { board: jest.fn(async () => boardSample) };
    const remote = { call: jest.fn(async () => { throw new Error('must not be called'); }) };
    const c = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: {}, now: () => NOW });
    const out = await c.read(user(['support'], 'u_7'), { workspace: 'global', owner: 'mine' });
    expect(out).toEqual(boardSample);
    expect(local.board).toHaveBeenCalledTimes(1);
    const [u, f, now] = local.board.mock.calls[0] as any[];
    expect(u).toEqual({ sub: 'u_7', roles: ['support'] });
    expect(f).toEqual({ workspace: 'global', owner: 'mine' });
    expect((now as Date).getTime()).toBe(NOW.getTime());
    expect(remote.call).not.toHaveBeenCalled();
    expect(ownerBoardRemoteMode({})).toBe(false);
    expect(ownerBoardRemoteMode({ [REMOTE]: 'false' })).toBe(false);
  });

  it('REMOTE ON calls owner-read-platform.opsQueueBoard with the closed input and returns the projected answer; local is never called', async () => {
    const local = { board: jest.fn(async () => boardSample) };
    const remote = { call: jest.fn(async () => boardSample) };
    const c = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'true' }, now: () => NOW });
    const out = await c.read(user(['ops_admin'], 'u_2'), { workspace: 'marketplace', sla: 'breached' });
    expect(out).toEqual(boardSample);
    expect(remote.call).toHaveBeenCalledTimes(1);
    const [port, op, input] = remote.call.mock.calls[0] as any[];
    expect(port).toBe('owner-read-platform');
    expect(op).toBe('opsQueueBoard');
    expect(input).toEqual({ caller: { sub: 'u_2', roles: ['ops_admin'] }, filters: { workspace: 'marketplace', sla: 'breached' } });
    expect(local.board).not.toHaveBeenCalled();
  });

  it('REMOTE ON: any port error, malformed answer or missing remote fails closed 503 with NO local fallback', async () => {
    const local = { board: jest.fn(async () => boardSample) };
    for (const remote of [
      { call: jest.fn(async () => { throw new Error('port down'); }) },
      { call: jest.fn(async () => ({ ...boardSample, extra: 'free text' })) },
      undefined,
    ]) {
      const c = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'true' }, now: () => NOW });
      await expect(c.read(user(['support']), {})).rejects.toBeInstanceOf(OwnerBoardUnavailableError);
      await expect(c.read(user(['support']), {})).rejects.toMatchObject({ status: 503 });
    }
    expect(local.board).not.toHaveBeenCalled();
  });

  it('invalid remote flag value fails closed 503 before any call; invalid input is 400 before any call', async () => {
    const local = { board: jest.fn(async () => boardSample) };
    const remote = { call: jest.fn(async () => boardSample) };
    const badFlag = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'maybe' } });
    await expect(badFlag.read(user(['support']), {})).rejects.toBeInstanceOf(OwnerBoardUnavailableError);
    const badInput = new OwnerQueueBoardReads({ board: local, remote: remote as never, env: { [REMOTE]: 'true' } });
    await expect(badInput.read(user(['support']), { extra: 'x' })).rejects.toBeInstanceOf(OwnerBoardInputError);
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
