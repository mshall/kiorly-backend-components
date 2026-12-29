import 'reflect-metadata';
import { beforeEach, afterEach, describe, expect, it, jest } from '@jest/globals';
import { Global, Module, type ArgumentsHost, type InjectionToken } from '@nestjs/common';
import { Test, type TestingModule } from '@nestjs/testing';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { ApiError, AllExceptionsFilter } from '../common/errors';
import { PortError, PortUnavailableError, type PortName } from '../service-ports/port-contract';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortRegistry } from '../service-ports/port-registry';
import { MemoryPortStateStore, PortStateStore } from '../service-ports/port-state-store';
import { PortServerController } from '../service-ports/port-server';
import { HttpPortTransport } from '../service-ports/http-port-transport';
import { encryptField } from '../common/crypto';
import { PrismaService } from '../prisma/prisma.service';
import { PayModule, PayService } from './pay-public';
import { PayOpsController } from './pay-ops.controller';
import { PayConnectionService } from './pay-connection.service';
import { PayReconcileService } from './pay-reconcile.service';
import { PayPayoutService } from './pay-payouts.service';
import { PayMetricsService } from './pay-metrics.service';
import { PayWebhookInboxService } from './pay-webhook-inbox.service';
import { PspConfigService } from './psp-config.service';
import { CommissionsModule } from '../commissions/commissions-public';
import { MarketplaceCommissionService } from '../commissions/marketplace-commission.service';
import { OutboxModule } from '../outbox/outbox-public';
import { ProvidersModule } from '../providers/providers-public';
import { MarketplaceCommissionController } from '../commissions/marketplace-commission.controller';
import { ProductKeyGuard } from '../control-plane/control-plane-public';

type Q = Record<string, unknown>;
type Env = Record<string, string | undefined>;

const PORT_NAME: PortName = 'pay-admin-owner';
const REMOTE_KEY = 'SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE';
const SERVE_KEY = 'SEPARATION_PORT_PAY_ADMIN_OWNER_SERVE';
const ENV_KEYS = [
  REMOTE_KEY, SERVE_KEY, 'SEPARATION_PORT_ALLOWED_CALLERS', 'SEPARATION_PEER_SHARED_URL', 'SEPARATION_PORT_SECRET',
  'SEPARATION_PORT_SECRET_PREVIOUS', 'KIORLY_PORT_TRANSPORT', 'KIORLY_SERVICE_ROLE', 'KX_PAY_WEBHOOK_INBOX',
  'JOBS_ENABLED', 'SEPARATION_PORT_CALLER', 'PAYMENT_MODE', 'PAYMENT_ROUTING',
];
const META_KEYS = ['id', 'psp', 'eventId', 'eventType', 'paymentRef', 'state', 'result', 'attempts', 'failureClass', 'lastError', 'replays', 'lastReplayBy', 'lastReplayAt', 'receivedAt', 'processedAt', 'nextAttemptAt'];
const SECRET_KEY_RE = /secret|token|apikey|password|hmac/i;
const OWNER_PORT_DEF = PORT_DEFS[PORT_NAME];

const metaRow = (over: Q = {}): Q => ({
  id: 'inb_1', psp: 'paymob', eventId: 'evt_1', eventType: 'payment.captured', paymentRef: 'pay_1', state: 'FAILED', result: null,
  attempts: 1, failureClass: 'TRANSIENT', lastError: 'timeout', replays: 0, lastReplayBy: null, lastReplayAt: null,
  receivedAt: new Date('2026-12-28T20:00:00.000Z'), processedAt: null, nextAttemptAt: new Date('2026-12-28T20:05:00.000Z'),
  ...over,
});

function collectKeys(v: unknown, acc: string[] = []): string[] {
  if (Array.isArray(v)) { for (const x of v) collectKeys(x, acc); return acc; }
  if (v && typeof v === 'object') {
    for (const [k, val] of Object.entries(v)) { acc.push(k); collectKeys(val, acc); }
  }
  return acc;
}

function expectApiErrorBody(err: unknown, status: number, code: string): Q {
  expect(err).toBeInstanceOf(ApiError);
  const e = err as ApiError;
  expect(e.getStatus()).toBe(status);
  const body = e.getResponse() as Q;
  expect(body.code).toBe(code);
  return body;
}

async function rejectionOf(p: Promise<unknown>): Promise<unknown> {
  try { await p; } catch (e) { return e; }
  throw new Error('expected promise to reject');
}

function filterBody(err: unknown): { status: number; body: Q } {
  let status = 0;
  let body: Q = {};
  const res = { status(s: number) { status = s; return res; }, json(b: Q) { body = b; return res; } };
  const host = { switchToHttp: () => ({ getResponse: () => res }) } as unknown as ArgumentsHost;
  new AllExceptionsFilter().catch(err, host);
  return { status, body };
}

function makeInboxPrisma(rows: Q[] = [metaRow()]) {
  const findMany = jest.fn(async (args?: Q) => {
    const sel = args?.select as Q | undefined;
    if (sel && !sel.state) return [] as Q[];
    return rows;
  });
  const updateMany = jest.fn(async (_args?: Q) => ({ count: 0 }));
  return { payWebhookInbox: { findMany, updateMany }, findMany, updateMany };
}

function makePspPrisma(rows: Q[] = []) {
  const findMany = jest.fn(async (_args?: Q) => rows);
  const findUnique = jest.fn(async () => undefined);
  const upsert = jest.fn(async (args: Q) => ({ id: 'row1', version: 1, ...(args.create as Q ?? {}), ...(args.update as Q ?? {}) }));
  const create = jest.fn(async (args: Q) => ({ id: 'aud1', ...(args as Q) }));
  const prisma = {
    pspSetting: { findMany, findUnique, upsert },
    auditLog: { create },
    $transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(prisma)),
  };
  return { prisma, findMany, upsert };
}

function commissionFixtureRows(): Q[] {
  const base = new Date('2026-12-01T00:00:00.000Z');
  const mk = (id: string, ruleKey: string, version: number, status: string, market: string, percentBps: number): Q => ({
    id, version, status, scope: 'MARKET', scopeRef: null, ruleKey, market, service: 'CLINIC_IN_PERSON',
    bookingSource: 'KIORLY_MARKETPLACE', visitKind: 'ANY', percentBps, capMinor: null, requiresPackageCap: false,
    eligibilityNote: 'fixture', effectiveFrom: base, effectiveTo: null, provenance: 'SEEDED_DRAFT',
    proposedBy: 'u1', decidedBy: status === 'ACTIVE' ? 'u2' : null,
  });
  return [
    mk('r_b1', 'eg:CLINIC_IN_PERSON:b', 1, 'DRAFT', 'EG', 500),
    mk('r_a2', 'eg:CLINIC_IN_PERSON:a', 2, 'ACTIVE', 'EG', 700),
    mk('r_a1', 'eg:CLINIC_IN_PERSON:a', 1, 'SUPERSEDED', 'EG', 600),
    mk('r_c1', 'eg:CLINIC_IN_PERSON:c', 1, 'PENDING', 'EG', 400),
    mk('r_s1', 'sa:CLINIC_IN_PERSON:a', 1, 'ACTIVE', 'SA', 800),
  ];
}

function makeCommissionPrisma(seed: Q[] = commissionFixtureRows()) {
  const rows = [...seed];
  const findMany = jest.fn(async (args?: Q) => {
    const where = (args?.where ?? {}) as Q;
    let out = rows.filter((r) => (where.market === undefined || r.market === where.market) && (where.status === undefined || r.status === where.status));
    const orderBy = args?.orderBy as Array<Q> | undefined;
    if (orderBy) {
      out = [...out].sort((a, b) => {
        for (const o of orderBy) {
          const k = Object.keys(o)[0]!;
          const dir = o[k] === 'desc' ? -1 : 1;
          const av = a[k] as string | number, bv = b[k] as string | number;
          if (av < bv) return -1 * dir;
          if (av > bv) return 1 * dir;
        }
        return 0;
      });
    }
    if (typeof args?.take === 'number') out = out.slice(0, args.take);
    return out;
  });
  const findFirst = jest.fn(async (_args?: Q) => null);
  const findUnique = jest.fn(async (args: Q) => rows.find((r) => r.id === (args.where as Q)?.id) ?? null);
  const findUniqueOrThrow = jest.fn(async (args: Q) => rows.find((r) => r.id === (args.where as Q)?.id) ?? { id: (args.where as Q)?.id });
  const create = jest.fn(async (args: Q) => {
    const row = { ...(args.data as Q), id: ((args.data as Q).id as string) ?? `new_${rows.length}` };
    rows.push(row);
    return row;
  });
  const update = jest.fn(async (args: Q) => {
    const id = (args.where as Q).id;
    const idx = rows.findIndex((r) => r.id === id);
    rows[idx] = { ...rows[idx], ...(args.data as Q) } as Q;
    return rows[idx];
  });
  const updateMany = jest.fn(async (args: Q) => {
    const where = (args?.where ?? {}) as Q;
    const statusCond = where.status as string | { in?: string[] } | undefined;
    const statusOk = (r: Q) => statusCond === undefined || (typeof statusCond === 'string' ? r.status === statusCond : statusCond.in ? statusCond.in.includes(r.status as string) : true);
    const matched = rows.filter((r) => (where.id === undefined || r.id === where.id) && statusOk(r));
    for (const r of matched) Object.assign(r, args.data as Q);
    return { count: matched.length };
  });
  const prisma: Q = {
    marketplaceCommissionRule: { findMany, findFirst, findUnique, findUniqueOrThrow, create, update, updateMany },
    marketplaceCommissionAccrual: { findUnique: jest.fn(async () => null), create: jest.fn(async (a: Q) => ({ ...(a.data as Q), id: 'acc_1' })), findMany: jest.fn(async () => []) },
    auditLog: { create: jest.fn(async () => ({ id: 'aud' })) },
  };
  prisma.$transaction = jest.fn(async (fn: unknown) => typeof fn === 'function' ? (fn as (tx: unknown) => Promise<unknown>)(prisma) : Promise.all(fn as Promise<unknown>[]));
  return { prisma, findMany, create, update, updateMany };
}

function makeClientMock() {
  return {
    payWebhookInboxList: jest.fn(async (_input?: Q) => [{ ...metaRow(), receivedAt: '2026-12-28T20:00:00.000Z', nextAttemptAt: '2026-12-28T20:05:00.000Z' }]),
    payWebhookInboxDrain: jest.fn(async (_input?: Q, _key?: string) => ({ processed: 2, failed: 1, dead: 0 })),
    pspSettingsView: jest.fn(async (market?: string) => [{ psp: 'paymob', settings: { market }, problems: [] }]),
    marketplaceCommissionRules: jest.fn(async (market?: string) => ({ market: market ?? 'EG', editorPath: '/commissions?tab=marketplace', note: 'n', rules: [] })),
  };
}

describe('pay-admin-owner service seams, HTTP boundary, timer and Nest wiring (T-14..T-29)', () => {
  let savedEnv: Env = {};
  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    for (const k of [REMOTE_KEY, SERVE_KEY, 'SEPARATION_PORT_ALLOWED_CALLERS', 'KIORLY_PORT_TRANSPORT']) delete process.env[k];
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; }
  });

  it('T-14 default OFF and explicit false run local bodies byte-identically with client present and 0 client calls', async () => {
    const client = makeClientMock();
    const prisma1 = makeInboxPrisma(), prisma2 = makeInboxPrisma();
    const pay = {};
    const inboxLocal = new PayWebhookInboxService(prisma1 as never, pay as never);
    const inboxFlagOff = new PayWebhookInboxService(prisma2 as never, pay as never, client as never);
    expect(await inboxFlagOff.list('FAILED', 5)).toEqual(await inboxLocal.list('FAILED', 5));
    expect(await inboxFlagOff.drain(10)).toEqual(await inboxLocal.drain(10));
    expect(prisma2.findMany).toHaveBeenCalledTimes(2);
    expect(prisma2.findMany.mock.calls[0]![0]).toEqual(expect.objectContaining({ where: { state: 'FAILED' }, take: 5 }));

    const pspLocal = new PspConfigService(makePspPrisma().prisma as never);
    const pspOff = makePspPrisma();
    const pspWithClient = new PspConfigService(pspOff.prisma as never, client as never);
    expect(await pspWithClient.view('EG')).toEqual(await pspLocal.view('EG'));

    const commLocal = new MarketplaceCommissionService(makeCommissionPrisma().prisma as never);
    const commP = makeCommissionPrisma();
    const commWithClient = new MarketplaceCommissionService(commP.prisma as never, client as never);
    expect(await commWithClient.list('EG')).toEqual(await commLocal.list('EG'));

    // N5 edge note: local flag-OFF keeps market '' and 65+ char inputs verbatim with a client injected.
    await commWithClient.list('');
    expect(commP.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { market: '' } }));
    expect(client.payWebhookInboxList).not.toHaveBeenCalled();
    expect(client.payWebhookInboxDrain).not.toHaveBeenCalled();
    expect(client.pspSettingsView).not.toHaveBeenCalled();
    expect(client.marketplaceCommissionRules).not.toHaveBeenCalled();

    process.env[REMOTE_KEY] = 'false';
    process.env.KIORLY_PORT_TRANSPORT = 'http';
    process.env.KIORLY_SERVICE_ROLE = 'marketplace';
    expect(await inboxFlagOff.list()).toEqual(await inboxLocal.list());
    expect(await pspWithClient.view()).toEqual(await pspLocal.view());
    expect(client.payWebhookInboxList).not.toHaveBeenCalled();
    expect(client.pspSettingsView).not.toHaveBeenCalled();
  });

  it('T-15 REMOTE normalized args reach client with F2 undefined-drop and 0 local Prisma calls; invalid input 400 with 0 calls', async () => {
    process.env[REMOTE_KEY] = 'true';
    const client = makeClientMock();
    const inboxP = makeInboxPrisma();
    const pspP = makePspPrisma();
    const commP = makeCommissionPrisma();
    const inbox = new PayWebhookInboxService(inboxP as never, {} as never, client as never);
    const psp = new PspConfigService(pspP.prisma as never, client as never);
    const comm = new MarketplaceCommissionService(commP.prisma as never, client as never);

    await inbox.list(undefined, undefined);
    expect(client.payWebhookInboxList).toHaveBeenLastCalledWith({});
    expect(Object.keys(client.payWebhookInboxList.mock.calls[0]![0] as Q)).toStrictEqual([]);
    await inbox.list('FAILED', undefined);
    expect(client.payWebhookInboxList).toHaveBeenLastCalledWith({ state: 'FAILED' });
    expect(Object.keys(client.payWebhookInboxList.mock.calls[1]![0] as Q)).toStrictEqual(['state']);
    await inbox.drain();
    expect(client.payWebhookInboxDrain).toHaveBeenLastCalledWith({ limit: 50 });
    expect(client.payWebhookInboxDrain.mock.calls[0]).toHaveLength(1);
    await psp.view('eg');
    expect(client.pspSettingsView).toHaveBeenLastCalledWith('EG');
    await comm.list('eg');
    expect(client.marketplaceCommissionRules).toHaveBeenLastCalledWith('eg');
    await comm.list('*');
    expect(client.marketplaceCommissionRules).toHaveBeenLastCalledWith('*');

    expect(inboxP.findMany).not.toHaveBeenCalled();
    expect(inboxP.updateMany).not.toHaveBeenCalled();
    expect(pspP.findMany).not.toHaveBeenCalled();
    expect(commP.findMany).not.toHaveBeenCalled();

    const callsBefore = client.payWebhookInboxList.mock.calls.length + client.payWebhookInboxDrain.mock.calls.length + client.pspSettingsView.mock.calls.length + client.marketplaceCommissionRules.mock.calls.length;
    for (const p of [inbox.list('BOGUS'), inbox.list('FAILED', 0), inbox.drain(201), psp.view('*'), psp.view('E1'), comm.list(''), comm.list('x'.repeat(65))]) {
      const e = await rejectionOf(p);
      expectApiErrorBody(e, 400, 'PAY_ADMIN_OWNER_BAD_INPUT');
    }
    expect(client.payWebhookInboxList.mock.calls.length + client.payWebhookInboxDrain.mock.calls.length + client.pspSettingsView.mock.calls.length + client.marketplaceCommissionRules.mock.calls.length).toBe(callsBefore);
    expect(inboxP.findMany).not.toHaveBeenCalled();
    expect(inboxP.updateMany).not.toHaveBeenCalled();
    expect(pspP.findMany).not.toHaveBeenCalled();
    expect(commP.findMany).not.toHaveBeenCalled();
  });

  it('F1 mis-wire REMOTE=true with client absent fails closed 503 ApiError with 0 local Prisma calls on all 4 methods', async () => {
    process.env[REMOTE_KEY] = 'true';
    const inboxP = makeInboxPrisma();
    const pspP = makePspPrisma();
    const commP = makeCommissionPrisma();
    const inbox = new PayWebhookInboxService(inboxP as never, {} as never);
    const psp = new PspConfigService(pspP.prisma as never);
    const comm = new MarketplaceCommissionService(commP.prisma as never);

    const results = await Promise.all([
      rejectionOf(inbox.list()), rejectionOf(inbox.drain()), rejectionOf(psp.view('EG')), rejectionOf(comm.list('EG')),
    ]);
    for (const e of results) {
      const body = expectApiErrorBody(e, 503, 'PAY_ADMIN_OWNER_UNAVAILABLE');
      expect(body).toMatchObject({ port: 'pay-admin-owner', reason: 'PAY_ADMIN_OWNER_DOWN', retryable: true });
      const http = filterBody(e);
      expect(http.status).toBe(503);
      expect(http.body).toMatchObject({ code: 'PAY_ADMIN_OWNER_UNAVAILABLE', port: 'pay-admin-owner', reason: 'PAY_ADMIN_OWNER_DOWN', retryable: true });
    }
    expect(inboxP.findMany).not.toHaveBeenCalled();
    expect(inboxP.updateMany).not.toHaveBeenCalled();
    expect(pspP.findMany).not.toHaveBeenCalled();
    expect(commP.findMany).not.toHaveBeenCalled();
  });

  it('typo REMOTE flag rejects 503 ApiError with 0 local and 0 client calls whether or not client is injected', async () => {
    process.env[REMOTE_KEY] = 'ture';
    const client = makeClientMock();
    for (const injected of [undefined, client]) {
      const inboxP = makeInboxPrisma(), pspP = makePspPrisma(), commP = makeCommissionPrisma();
      const inbox = new PayWebhookInboxService(inboxP as never, {} as never, injected as never);
      const psp = new PspConfigService(pspP.prisma as never, injected as never);
      const comm = new MarketplaceCommissionService(commP.prisma as never, injected as never);
      for (const p of [inbox.list(), inbox.drain(), psp.view(), comm.list()]) {
        const e = await rejectionOf(p);
        expectApiErrorBody(e, 503, 'PAY_ADMIN_OWNER_UNAVAILABLE');
      }
      expect(inboxP.findMany).not.toHaveBeenCalled();
      expect(inboxP.updateMany).not.toHaveBeenCalled();
      expect(pspP.findMany).not.toHaveBeenCalled();
      expect(commP.findMany).not.toHaveBeenCalled();
      expect(client.payWebhookInboxList).not.toHaveBeenCalled();
      expect(client.pspSettingsView).not.toHaveBeenCalled();
    }
  });

  it('T-16 real client timeout/down maps to 503 ApiError body with port/reason/retryable (+uncertain/retrySameKey on timeout) via AllExceptionsFilter, 0 local DB and no rows() cache', async () => {
    process.env[REMOTE_KEY] = 'true';
    const { PayAdminOwnerClient } = await import('../pay-admin-owner-port/pay-admin-owner-client');
    for (const mode of ['timeout', 'down'] as const) {
      const remoteCall = jest.fn(async () => { throw mode === 'timeout' ? new PortUnavailableError('PORT_TIMEOUT') : new PortError(503, 'PEER_SECRET_DETAIL'); });
      const client = new PayAdminOwnerClient({ remote: { call: remoteCall } });
      const inboxP = makeInboxPrisma(), pspP = makePspPrisma(), commP = makeCommissionPrisma();
      const inbox = new PayWebhookInboxService(inboxP as never, {} as never, client as never);
      const psp = new PspConfigService(pspP.prisma as never, client as never);
      const comm = new MarketplaceCommissionService(commP.prisma as never, client as never);

      for (const fn of [() => inbox.list(), () => inbox.drain(), () => psp.view('EG'), () => psp.view('EG'), () => comm.list('EG')]) {
        const e = await rejectionOf(fn());
        const body = expectApiErrorBody(e, 503, 'PAY_ADMIN_OWNER_UNAVAILABLE');
        expect(body.port).toBe('pay-admin-owner');
        expect(body.reason).toBe('PAY_ADMIN_OWNER_DOWN');
        expect(body.retryable).toBe(true);
        expect(JSON.stringify(body)).not.toContain('PEER_SECRET_DETAIL');
        if (mode === 'timeout') { expect(body.uncertain).toBe(true); expect(body.retrySameKey).toBe(true); }
        else expect(body.uncertain).not.toBe(true);
        const http = filterBody(e);
        expect(http.status).toBe(503);
        expect(http.body.code).toBe('PAY_ADMIN_OWNER_UNAVAILABLE');
        expect(http.body.port).toBe('pay-admin-owner');
      }
      expect(pspP.findMany).not.toHaveBeenCalled();
      expect(inboxP.findMany).not.toHaveBeenCalled();
      expect(inboxP.updateMany).not.toHaveBeenCalled();
      expect(commP.findMany).not.toHaveBeenCalled();
      expect(remoteCall).toHaveBeenCalled();
    }
  });

  async function startSeamHttpApp(transportCall: (port: string, op: string, input: unknown, key?: string) => Promise<unknown>): Promise<{ url: string; close: () => Promise<void>; inboxP: ReturnType<typeof makeInboxPrisma>; pspP: ReturnType<typeof makePspPrisma>; commP: ReturnType<typeof makeCommissionPrisma> }> {
    const { PayAdminOwnerClient } = await import('../pay-admin-owner-port/pay-admin-owner-client');
    const client = new PayAdminOwnerClient({ remote: { call: transportCall } });
    const inboxP = makeInboxPrisma(), pspP = makePspPrisma(), commP = makeCommissionPrisma();
    const mod = await Test.createTestingModule({
      controllers: [PayOpsController, MarketplaceCommissionController],
      providers: [
        { provide: PspConfigService, useValue: new PspConfigService(pspP.prisma as never, client as never) },
        { provide: PayWebhookInboxService, useValue: new PayWebhookInboxService(inboxP as never, {} as never, client as never) },
        { provide: MarketplaceCommissionService, useValue: new MarketplaceCommissionService(commP.prisma as never, client as never) },
        { provide: PayService, useValue: {} }, { provide: PayConnectionService, useValue: {} },
        { provide: PayReconcileService, useValue: {} }, { provide: PayPayoutService, useValue: {} }, { provide: PayMetricsService, useValue: {} },
      ],
    }).compile();
    const app = mod.createNestApplication();
    app.useGlobalFilters(new AllExceptionsFilter());
    app.use((req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { sub: 'ops_1', roles: ['super_admin'] }; next(); });
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    return { url: `http://127.0.0.1:${address.port}`, close: async () => { await app.close(); }, inboxP, pspP, commP };
  }

  it('T-17 HTTP level Nest app + AllExceptionsFilter answers 503 (never 500 INTERNAL_ERROR) on the 3 GET routes when owner is down', async () => {
    process.env[REMOTE_KEY] = 'true';
    const transportCall = jest.fn(async () => { throw new PortUnavailableError('PORT_NETWORK'); });
    const srv = await startSeamHttpApp(transportCall);
    try {
      for (const path of ['/admin/payments/webhook-inbox', '/admin/payments/settings', '/admin/commissions/marketplace']) {
        const res = await fetch(srv.url + path);
        const body = await res.json() as Q;
        expect(res.status).toBe(503);
        expect(body.code).toBe('PAY_ADMIN_OWNER_UNAVAILABLE');
        expect(body.port).toBe('pay-admin-owner');
        expect(body.reason).toBe('PAY_ADMIN_OWNER_DOWN');
        expect(body.retryable).toBe(true);
      }
      expect(srv.inboxP.findMany).not.toHaveBeenCalled();
      expect(srv.pspP.findMany).not.toHaveBeenCalled();
      expect(srv.commP.findMany).not.toHaveBeenCalled();
    } finally { await srv.close(); }
  });

  it('T-18 HTTP level owner own 400 passes as 400; 401/403/404/409/501 and timeouts map to 503', async () => {
    process.env[REMOTE_KEY] = 'true';
    let currentError: unknown = new PortError(400, 'PAY_ADMIN_OWNER_BAD_INPUT');
    const srv = await startSeamHttpApp(async () => { throw currentError; });
    try {
      const bad = await fetch(srv.url + '/admin/payments/settings');
      expect(bad.status).toBe(400);
      expect((await bad.json() as Q).code).toBe('PAY_ADMIN_OWNER_BAD_INPUT');

      for (const err of [
        new PortError(401, 'BAD_SIGNATURE'), new PortError(403, 'CALLER_NOT_ALLOWED'), new PortError(404, 'PORT_NOT_SERVED'),
        new PortError(409, 'IDEMPOTENCY_KEY_REUSED'), new PortError(409, 'REQUEST_IN_FLIGHT'), new PortError(501, 'PORT_OP_NOT_WIRED'),
        new PortUnavailableError('PORT_TIMEOUT'), new PortUnavailableError('PORT_NETWORK'),
      ]) {
        currentError = err;
        const res = await fetch(srv.url + '/admin/payments/webhook-inbox');
        const body = await res.json() as Q;
        expect(res.status).toBe(503);
        expect(body).toMatchObject({ code: 'PAY_ADMIN_OWNER_UNAVAILABLE', port: 'pay-admin-owner', reason: 'PAY_ADMIN_OWNER_DOWN', retryable: true });
      }
      expect(srv.inboxP.findMany).not.toHaveBeenCalled();
      expect(srv.pspP.findMany).not.toHaveBeenCalled();
    } finally { await srv.close(); }
  });

  it('T-19 timer gate: pure payAdminTimerEnabled + no interval in REMOTE, local 30s interval in LOCAL, per-tick gate, clean destroy', async () => {
    const { payAdminTimerEnabled } = await import('../common/ports/pay-admin-owner-port');
    expect(payAdminTimerEnabled({ [REMOTE_KEY]: 'true' })).toBe(false);
    expect(payAdminTimerEnabled({ [REMOTE_KEY]: 'false' })).toBe(true);
    expect(payAdminTimerEnabled({})).toBe(true);

    jest.useFakeTimers();
    process.env.JOBS_ENABLED = 'true';
    process.env.KX_PAY_WEBHOOK_INBOX = 'true';

    process.env[REMOTE_KEY] = 'true';
    const remoteSvc = new PayWebhookInboxService(makeInboxPrisma() as never, {} as never, makeClientMock() as never);
    const remoteDrain = jest.spyOn(remoteSvc, 'drain').mockResolvedValue({ processed: 0, failed: 0, dead: 0 });
    remoteSvc.onModuleInit();
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(90_000);
    await Promise.resolve();
    expect(remoteDrain).not.toHaveBeenCalled();
    remoteSvc.onModuleDestroy();

    delete process.env[REMOTE_KEY];
    const localSvc = new PayWebhookInboxService(makeInboxPrisma() as never, {} as never);
    const localDrain = jest.spyOn(localSvc, 'drain').mockResolvedValue({ processed: 0, failed: 0, dead: 0 });
    localSvc.onModuleInit();
    expect(jest.getTimerCount()).toBe(1);
    jest.advanceTimersByTime(30_000);
    await Promise.resolve();
    expect(localDrain).toHaveBeenCalledTimes(1);
    // Flipping to REMOTE while a local timer is running stops further ticks from driving drains.
    process.env[REMOTE_KEY] = 'true';
    jest.advanceTimersByTime(30_000);
    await Promise.resolve();
    expect(localDrain).toHaveBeenCalledTimes(1);
    localSvc.onModuleDestroy();
    expect(jest.getTimerCount()).toBe(0);
  });

  it('T-20 scope pin: REMOTE on settingsFor, choose, candidates, all and update still use local rows and rows() cache', async () => {
    process.env[REMOTE_KEY] = 'true';
    const client = makeClientMock();
    const pspP = makePspPrisma([{ psp: 'paymob', market: '*', settings: { enabled: true, order: 10 } }]);
    const psp = new PspConfigService(pspP.prisma as never, client as never);
    await psp.settingsFor('paymob', 'EG');
    await psp.all('EG');
    await psp.choose({ currency: 'EGP', requested: 'paymob' });
    await psp.candidates({ currency: 'EGP' });
    const beforeReads = pspP.findMany.mock.calls.length;
    await psp.update('paymob', 'EG', { enabled: false }, 'ops_1');
    expect(pspP.findMany.mock.calls.length).toBeGreaterThanOrEqual(beforeReads);
    expect(pspP.upsert).toHaveBeenCalled();
    expect(pspP.findMany).toHaveBeenCalled();
    expect(client.pspSettingsView).not.toHaveBeenCalled();
    expect(client.payWebhookInboxList).not.toHaveBeenCalled();
    expect(client.marketplaceCommissionRules).not.toHaveBeenCalled();
  });

  it('T-21 scope pin: REMOTE on commission draft/submit/decide/withdraw/preview/postEvent stay local and never call client', async () => {
    process.env[REMOTE_KEY] = 'true';
    const client = makeClientMock();
    const seed = commissionFixtureRows();
    const draft = seed.find((r) => r.status === 'DRAFT')!;
    const pending = seed.find((r) => r.status === 'PENDING')!;
    const cp = makeCommissionPrisma([...seed]);
    const findFirstPin = jest.fn(async () => null);
    (cp.prisma.marketplaceCommissionRule as Q).findFirst = findFirstPin;
    const comm = new MarketplaceCommissionService(cp.prisma as never, client as never);

    await comm.upsertDraft({ actor: 'u1', market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIORLY_MARKETPLACE', visitKind: 'ANY', scope: 'MARKET', percentBps: 550, eligibilityNote: 'fixture draft' });
    const submitted = await comm.submit({ id: String(draft.id), actor: 'u1' });
    expect(submitted).toBeDefined();
    await comm.decide({ id: String(pending.id), approve: true, actor: 'u2' });
    await comm.withdraw({ id: String(draft.id), actor: 'u1' });
    await comm.preview({ market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIORLY_MARKETPLACE', patientKnownToFacility: true, collectedServiceMinor: 10000 });
    await comm.postEvent({ eventKey: 'evt_local_pin_1', eventType: 'COMPLETED_PAID', market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIORLY_MARKETPLACE', patientKnownToFacility: true, collectedServiceMinor: 10000 });

    expect(client.marketplaceCommissionRules).not.toHaveBeenCalled();
    expect(client.payWebhookInboxList).not.toHaveBeenCalled();
    expect(client.pspSettingsView).not.toHaveBeenCalled();
    expect(findFirstPin).toHaveBeenCalled();
    expect(cp.findMany).toHaveBeenCalled();
    expect(cp.updateMany).toHaveBeenCalled();
  });

  it('T-22 @Global client module makes PAY_ADMIN_OWNER_CLIENT visible in real PayModule and CommissionsModule; absent token + REMOTE is 503', async () => {
    const { PayAdminOwnerClientModule } = await import('../pay-admin-owner-port/pay-admin-owner-client.module');
    const { PAY_ADMIN_OWNER_CLIENT, PayAdminOwnerClient } = await import('../pay-admin-owner-port/pay-admin-owner-port-public');

    const seamTokens = new Set<unknown>([PayWebhookInboxService, PspConfigService, MarketplaceCommissionService]);
    const buildWithSeams = async (imports: unknown[], prismaStub: unknown) => {
      const controllerDepTokens = new Map<InjectionToken, true>();
      const overrideTokens: InjectionToken[] = [];
      for (const m of [PayModule, CommissionsModule]) {
        const providers = (Reflect.getMetadata('providers', m) ?? []) as unknown[];
        for (const p of providers) {
          const token = (typeof p === 'function' ? p : (p as { provide?: unknown }).provide) as InjectionToken | undefined;
          if (token && !seamTokens.has(token)) overrideTokens.push(token);
        }
        const controllers = (Reflect.getMetadata('controllers', m) ?? []) as object[];
        for (const ctrl of controllers) {
          for (const t of (Reflect.getMetadata('design:paramtypes', ctrl) ?? []) as InjectionToken[]) {
            if (t && t !== Object && t !== PrismaService && !seamTokens.has(t)) controllerDepTokens.set(t, true);
          }
          for (const d of (Reflect.getMetadata('self:paramtypes', ctrl) ?? []) as Array<{ param?: InjectionToken }>) {
            if (d.param && d.param !== PrismaService && !seamTokens.has(d.param)) controllerDepTokens.set(d.param, true);
          }
        }
      }
      let tb = Test.createTestingModule({ imports: [...imports, stubPrismaModule(prismaStub, [...controllerDepTokens.keys()])] as never });
      for (const t of overrideTokens) tb = tb.overrideProvider(t as never).useValue({});
      tb = tb.overrideModule(OutboxModule).useModule(stubModule('OutboxStubT22'))
        .overrideModule(ProvidersModule).useModule(stubModule('ProvidersStubT22'))
        .overrideGuard(ProductKeyGuard).useValue({ canActivate: () => true });
      return tb.compile();
    };

    process.env[REMOTE_KEY] = 'false';
    const prismaStub = { ...makeInboxPrisma(), ...makePspPrisma().prisma, ...makeCommissionPrisma().prisma };
    const mod = await buildWithSeams([PayAdminOwnerClientModule, PayModule, CommissionsModule], prismaStub);
    try {
      const inbox = mod.get(PayWebhookInboxService, { strict: false });
      const psp = mod.get(PspConfigService, { strict: false });
      const comm = mod.get(MarketplaceCommissionService, { strict: false });
      for (const svc of [inbox, psp, comm]) {
        expect((svc as unknown as { payAdminClient?: unknown }).payAdminClient).toBeInstanceOf(PayAdminOwnerClient);
      }
      expect(mod.get(PAY_ADMIN_OWNER_CLIENT, { strict: false })).toBeDefined();
    } finally { await mod.close(); }

    process.env[REMOTE_KEY] = 'true';
    const bareInboxP = makeInboxPrisma(), barePspP = makePspPrisma(), bareCommP = makeCommissionPrisma();
    const barePrisma = {
      payWebhookInbox: bareInboxP.payWebhookInbox,
      pspSetting: barePspP.prisma.pspSetting,
      marketplaceCommissionRule: (bareCommP.prisma.marketplaceCommissionRule as Q),
    };
    const bare = await buildWithSeams([PayModule, CommissionsModule], barePrisma);
    try {
      const ib = bare.get(PayWebhookInboxService, { strict: false });
      const ps = bare.get(PspConfigService, { strict: false });
      const cm = bare.get(MarketplaceCommissionService, { strict: false });
      for (const p of [ib.list(), ib.drain(), ps.view('EG'), cm.list('EG')]) {
        expectApiErrorBody(await rejectionOf(p), 503, 'PAY_ADMIN_OWNER_UNAVAILABLE');
      }
      expect(bareInboxP.findMany).not.toHaveBeenCalled();
      expect(bareInboxP.updateMany).not.toHaveBeenCalled();
      expect(barePspP.findMany).not.toHaveBeenCalled();
      expect(bareCommP.findMany).not.toHaveBeenCalled();
    } finally { await bare.close(); }
  });

  it('T-23 packaging, entry, barrel purity and module graph rules', async () => {
    const pkg = JSON.parse(readFileSync(resolve(__dirname, '../../package.json'), 'utf8')) as { version: string; exports: Record<string, { types?: string; default?: string }> };
    expect(pkg.version).toBe('0.95.0'); // W1 comms slice 3: messageStatus templateId view field; next free minor after 0.94.0 (W1 comms owner-port activeTemplate, PR 256; stacked on its branch until merged) — if another minor lands first this branch rebases and bumps again; earlier: 0.94.0 (activeTemplate), 0.89.0 (252), 0.90.0 (249), 0.91.0 (253)
    expect(pkg.exports['./pay-admin-owner-port']).toEqual({ types: './dist/entry/pay-admin-owner-port.d.ts', default: './dist/entry/pay-admin-owner-port.js' });
    const entryPath = resolve(__dirname, '../entry/pay-admin-owner-port.ts');
    expect(existsSync(entryPath)).toBe(true);
    expect(readFileSync(entryPath, 'utf8')).toContain("export * as payAdminOwnerPort from '../pay-admin-owner-port/pay-admin-owner-port-public';");

    const contractSrc = readFileSync(resolve(__dirname, '../common/ports/pay-admin-owner-port.ts'), 'utf8');
    expect(contractSrc).not.toMatch(/from\s+['"][^'"]*@nestjs/);
    expect(contractSrc).not.toMatch(/from\s+['"][^'"]*service-ports/);

    const entryNs = await import('../entry/pay-admin-owner-port');
    expect(entryNs.payAdminOwnerPort.PayAdminOwnerClientModule).toBeDefined();
    expect(entryNs.payAdminOwnerPort.PayAdminOwnerPortModule).toBeDefined();
    expect(entryNs.payAdminOwnerPort.buildPayAdminLocalHandlers).toBeDefined();
  });

  async function startOwnerLoopback(local: Q) {
    const { PayAdminOwnerPortHandlers } = await import('../pay-admin-owner-port/pay-admin-owner-port-handlers');
    const registry = new PortRegistry();
    const store = new MemoryPortStateStore();
    process.env[SERVE_KEY] = 'true';
    delete process.env[REMOTE_KEY];
    process.env.SEPARATION_PORT_ALLOWED_CALLERS = 'marketplace';
    process.env.SEPARATION_PORT_SECRET = 'owner-loopback-secret-0123456789abcdef';
    const h = new PayAdminOwnerPortHandlers(registry, local as never, process.env);
    h.onModuleInit();
    const mod = await Test.createTestingModule({
      controllers: [PortServerController],
      providers: [{ provide: PortRegistry, useValue: registry }, { provide: PortStateStore, useValue: store }],
    }).compile();
    const app = mod.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    app.useGlobalFilters(new AllExceptionsFilter());
    await app.listen(0, '127.0.0.1');
    const address = app.getHttpServer().address() as { port: number };
    return { baseUrl: `http://127.0.0.1:${address.port}`, close: async () => { await app.close(); }, registry };
  }

  it('T-24 real PortServerController + HttpPortTransport loopback: signed allowed call, bad sig 401, unlisted caller 403 (client 503), typed codes and clean 503', async () => {
    const { PayAdminOwnerClient } = await import('../pay-admin-owner-port/pay-admin-owner-client');
    const { buildPayAdminLocalHandlers } = await import('../pay-admin-owner-port/pay-admin-owner-local-handlers');
    const inboxP = makeInboxPrisma([metaRow({ eventEnc: 'cipher', rawEnc: 'cipher2', payload: 'secret-payload' })]);
    const local = buildPayAdminLocalHandlers({
      inbox: new PayWebhookInboxService(inboxP as never, {} as never),
      psp: { view: async () => [{ psp: 'paymob', settings: { enabled: true }, problems: [] }] } as never,
      commission: { list: async (m?: string) => ({ market: m ?? 'EG', editorPath: '/p', note: 'n', rules: [] }) } as never,
    });
    const owner = await startOwnerLoopback(local as unknown as Q);
    const transport = (envOver: Env = {}) => new HttpPortTransport({
      env: {
        SEPARATION_PEER_SHARED_URL: owner.baseUrl, SEPARATION_PORT_SECRET: 'owner-loopback-secret-0123456789abcdef',
        SEPARATION_PORT_CALLER: 'marketplace', KIORLY_SERVICE_ROLE: 'marketplace', ...envOver,
      },
      retries: 0, sleep: async () => {},
    });
    try {
      const t = transport();
      const viaTransport = new PayAdminOwnerClient({ remote: { call: (_port, op, input, key) => t.call(OWNER_PORT_DEF, op, input, key) } });
      const listOut = await viaTransport.payWebhookInboxList({ state: 'FAILED' }) as Array<Q>;
      expect(listOut).toHaveLength(1);
      expect(Object.keys(listOut[0]!).sort()).toEqual([...META_KEYS].sort());
      expect(listOut[0]!.eventEnc).toBeUndefined();

      await expect(transport({ SEPARATION_PORT_SECRET: 'wrong-owner-loopback-secret-000000000000' }).call(OWNER_PORT_DEF, 'payWebhookInboxList', {})).rejects.toMatchObject({ status: 401, code: 'BAD_SIGNATURE' });
      const badSigClient = new PayAdminOwnerClient({ remote: { call: (_p, op, input, key) => transport({ SEPARATION_PORT_SECRET: 'wrong-owner-loopback-secret-000000000000' }).call(OWNER_PORT_DEF, op, input, key) } });
      await expect(badSigClient.payWebhookInboxList({})).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });

      const unlistedT = transport({ SEPARATION_PORT_CALLER: 'provider' });
      await expect(unlistedT.call(OWNER_PORT_DEF, 'payWebhookInboxList', {})).rejects.toMatchObject({ status: 403, code: 'CALLER_NOT_ALLOWED' });
      const unlistedClient = new PayAdminOwnerClient({ remote: { call: (_p, op, input, key) => unlistedT.call(OWNER_PORT_DEF, op, input, key) } });
      await expect(unlistedClient.payWebhookInboxList({})).rejects.toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });

      await expect(t.call(OWNER_PORT_DEF, 'payWebhookInboxList', { state: 'NOT_A_STATE' })).rejects.toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
      await expect(viaTransport.payWebhookInboxList({ state: 'NOT_A_STATE' })).rejects.toMatchObject({ status: 400, code: 'PAY_ADMIN_OWNER_BAD_INPUT' });
    } finally { await owner.close(); }

    // Non-typed local throw becomes clean 503 on the wire without peer detail.
    const failingOwner = await startOwnerLoopback({
      payWebhookInboxList: async () => { throw new Error('secret peer detail text'); },
      payWebhookInboxDrain: async () => ({ processed: 0, failed: 0, dead: 0 }),
      pspSettingsView: async () => [],
      marketplaceCommissionRules: async () => ({ market: 'EG', editorPath: '/p', note: 'n', rules: [] }),
    });
    try {
      const t2 = new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: failingOwner.baseUrl, SEPARATION_PORT_SECRET: 'owner-loopback-secret-0123456789abcdef', SEPARATION_PORT_CALLER: 'marketplace' }, retries: 0, sleep: async () => {} });
      const c2 = new PayAdminOwnerClient({ remote: { call: (_p, op, input, key) => t2.call(OWNER_PORT_DEF, op, input, key) } });
      const err = await rejectionOf(c2.payWebhookInboxList({}));
      expect(err).toMatchObject({ status: 503, code: 'PAY_ADMIN_OWNER_UNAVAILABLE' });
      expect(JSON.stringify(err)).not.toContain('secret peer detail text');
    } finally { await failingOwner.close(); }
  });

  it('T-25 drain idempotency: same key replays counts once, two keys run twice, concurrent drains process each row once by atomic claim', async () => {
    const { PayAdminOwnerClient } = await import('../pay-admin-owner-port/pay-admin-owner-client');
    const registry = new PortRegistry();
    const drainLocal = jest.fn(async () => ({ processed: 3, failed: 1, dead: 0 }));
    const { createPayAdminOwnerPortHandler } = await import('../common/ports/pay-admin-owner-port');
    for (const op of ['payWebhookInboxList', 'payWebhookInboxDrain', 'pspSettingsView', 'marketplaceCommissionRules'] as const) {
      const pure = createPayAdminOwnerPortHandler(op, { payWebhookInboxDrain: drainLocal, payWebhookInboxList: async () => [], pspSettingsView: async () => [], marketplaceCommissionRules: async () => ({ market: 'EG', editorPath: '/p', note: 'n', rules: [] }) }, {});
      registry.register('pay-admin-owner', op, async (input: unknown, ctx: { idempotencyKey?: string; port?: PortName; op?: string; remote?: boolean }) => pure(input, ctx));
    }
    const store = new MemoryPortStateStore();
    const mod = await Test.createTestingModule({ controllers: [PortServerController], providers: [{ provide: PortRegistry, useValue: registry }, { provide: PortStateStore, useValue: store }] }).compile();
    process.env[SERVE_KEY] = 'true';
    process.env.SEPARATION_PORT_SECRET = 'drain-idem-secret-0123456789abcdef00';
    delete process.env.SEPARATION_PORT_ALLOWED_CALLERS;
    const app = mod.createNestApplication({ rawBody: true });
    app.setGlobalPrefix('api/v1');
    await app.listen(0, '127.0.0.1');
    const baseUrl = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
    try {
      const t = new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: baseUrl, SEPARATION_PORT_SECRET: process.env.SEPARATION_PORT_SECRET, SEPARATION_PORT_CALLER: 'marketplace' }, retries: 0, sleep: async () => {} });
      const client = new PayAdminOwnerClient({ remote: { call: (_p, op, input, key) => t.call(OWNER_PORT_DEF, op, input, key) } });
      const r1 = await client.payWebhookInboxDrain({ limit: 20 }, 'pay-admin-drain:same-key-1');
      const r2 = await client.payWebhookInboxDrain({ limit: 20 }, 'pay-admin-drain:same-key-1');
      expect(r1).toEqual({ processed: 3, failed: 1, dead: 0 });
      expect(r2).toEqual(r1);
      expect(drainLocal).toHaveBeenCalledTimes(1);
      await client.payWebhookInboxDrain({ limit: 20 }, 'pay-admin-drain:other-key-2');
      expect(drainLocal).toHaveBeenCalledTimes(2);
    } finally { await app.close(); }

    // Concurrent local drains over two inbox rows: atomic updateMany claim lets each row be processed once.
    const stored: Array<Q & { id: string; state: string; attempts: number; eventEnc: string }> = [
      { ...metaRow({ id: 'row_a', state: 'FAILED', attempts: 1 }), eventEnc: encryptField(JSON.stringify({ type: 'payment.captured' })) } as Q & { id: string; state: string; attempts: number; eventEnc: string },
      { ...metaRow({ id: 'row_b', state: 'FAILED', attempts: 1 }), eventEnc: encryptField(JSON.stringify({ type: 'payment.captured' })) } as Q & { id: string; state: string; attempts: number; eventEnc: string },
    ];
    const atomicPrisma = {
      payWebhookInbox: {
        updateMany: jest.fn(async (args: { where: Q; data: Q }) => {
          const w = args.where;
          if (w.id) {
            const row = stored.find((r) => r.id === w.id);
            const states = (w.state as Q | undefined)?.in as string[] | undefined;
            if (!row || (states && !states.includes(row.state))) return { count: 0 };
            const data = { ...(args.data as Q) } as Q;
            delete data.attempts; // handled via increment below
            Object.assign(row, data);
            row.attempts += 1;
            return { count: 1 };
          }
          return { count: 0 };
        }),
        findMany: jest.fn(async () => stored.map((r) => ({ id: r.id }))),
        findUniqueOrThrow: jest.fn(async (args: { where: { id: string } }) => stored.find((r) => r.id === args.where.id)!),
        update: jest.fn(async (args: { where: { id: string }; data: Q }) => { const row = stored.find((r) => r.id === args.where.id)!; Object.assign(row, args.data); return row; }),
      },
      auditLog: { create: jest.fn(async () => ({})) },
    };
    const verified = jest.fn(async (_psp: string, _ev: unknown) => ({ status: 'PROCESSED' }));
    const localInbox = new PayWebhookInboxService(atomicPrisma as never, { processVerifiedEvent: verified } as never);
    await Promise.all([localInbox.drain(10), localInbox.drain(10)]);
    expect(verified).toHaveBeenCalledTimes(2);
    expect(stored.every((r) => r.state === 'PROCESSED' && r.attempts === 2)).toBe(true);
  });

  it('T-26 wire parity: remote client JSON equals JSON-serialised local output for list, settings and rules with secrets stripped', async () => {
    const { PayAdminOwnerClient } = await import('../pay-admin-owner-port/pay-admin-owner-client');
    const { assertPayAdminOwnerResult } = await import('../common/ports/pay-admin-owner-port');
    const dirtyRows = [metaRow({ eventEnc: 'enc', rawEnc: 'raw', payload: { a: 1 }, updatedAt: new Date(), extra: 1 })];
    const localListJson = assertPayAdminOwnerResult('payWebhookInboxList', dirtyRows);
    const pspLocal = new PspConfigService(makePspPrisma([]).prisma as never);
    const localSettings = await pspLocal.view('EG');
    const commLocal = new MarketplaceCommissionService(makeCommissionPrisma().prisma as never);
    const localRules = await commLocal.list('EG');

    // Remote transport returns owner-projected JSON (pure JSON round trip on the wire).
    const tCall = jest.fn(async (_p: string, op: string) => {
      if (op === 'payWebhookInboxList') return JSON.parse(JSON.stringify(assertPayAdminOwnerResult('payWebhookInboxList', dirtyRows)));
      if (op === 'pspSettingsView') return JSON.parse(JSON.stringify(assertPayAdminOwnerResult('pspSettingsView', localSettings)));
      return JSON.parse(JSON.stringify(assertPayAdminOwnerResult('marketplaceCommissionRules', localRules)));
    });
    const client = new PayAdminOwnerClient({ remote: { call: tCall } });
    const remoteList = await client.payWebhookInboxList({ state: 'FAILED' });
    expect(remoteList).toEqual(localListJson);
    expect(Object.keys(remoteList[0]!).sort()).toEqual([...META_KEYS].sort());
    for (const bad of ['eventEnc', 'rawEnc', 'payload']) expect(remoteList[0]).not.toHaveProperty(bad);
    expect(await client.pspSettingsView('EG')).toEqual(JSON.parse(JSON.stringify(localSettings)));
    expect(await client.marketplaceCommissionRules('EG')).toEqual(JSON.parse(JSON.stringify(localRules)));
  });

  it('T-27 fixture parity matrix: DRAFT/PENDING/ACTIVE/SUPERSEDED versions, ruleKey asc/version desc order, 500 cap, PSP market rows', async () => {
    const { PayAdminOwnerClient } = await import('../pay-admin-owner-port/pay-admin-owner-client');
    const { assertPayAdminOwnerResult } = await import('../common/ports/pay-admin-owner-port');
    const seed = commissionFixtureRows();
    const extra: Q[] = [];
    for (let i = 0; i < 505; i++) {
      extra.push({
        ...seed[0]!, id: `bulk_${i}`, ruleKey: `bulk:${String(i).padStart(4, '0')}`, version: 1, market: 'BULK',
      });
    }
    const cp = makeCommissionPrisma([...seed, ...extra]);
    const comm = new MarketplaceCommissionService(cp.prisma as never);
    for (const m of ['EG', 'eg', '*', 'E1']) {
      const localOut = await comm.list(m);
      expect(cp.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ where: { market: m }, orderBy: [{ ruleKey: 'asc' }, { version: 'desc' }], take: 500 }));
      const remoteOut = await new PayAdminOwnerClient({ remote: { call: async () => assertPayAdminOwnerResult('marketplaceCommissionRules', JSON.parse(JSON.stringify(localOut))) } }).marketplaceCommissionRules(m);
      expect(remoteOut).toEqual(JSON.parse(JSON.stringify(localOut)));
    }
    const bulkOut = await comm.list('BULK');
    expect(cp.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 500 }));
    expect(bulkOut.rules.length).toBe(500);
    expect(bulkOut.rules[0]!.ruleKey).toBe('bulk:0000');
    expect(bulkOut.rules[bulkOut.rules.length - 1]!.ruleKey).toBe('bulk:0499');

    const pspRows = [
      { psp: 'paymob', market: 'EG', settings: { enabled: true } },
      { psp: 'paymob', market: 'SA', settings: { enabled: false } },
    ];
    const pspLocal = new PspConfigService(makePspPrisma(pspRows).prisma as never);
    for (const m of ['EG', 'SA']) {
      const l = await pspLocal.view(m);
      const r = await new PayAdminOwnerClient({ remote: { call: async () => assertPayAdminOwnerResult('pspSettingsView', JSON.parse(JSON.stringify(l))) } }).pspSettingsView(m);
      expect(r).toEqual(JSON.parse(JSON.stringify(l)));
      expect(r[0]).toEqual(expect.objectContaining({ psp: expect.any(String), settings: expect.any(Object), problems: expect.any(Array) }));
    }
  });

  it('T-28 default-OFF boot parity: PayModule/CommissionsModule imports and exports unchanged (no module wiring needed for optional client)', async () => {
    const { PayAdminOwnerClientModule } = await import('../pay-admin-owner-port/pay-admin-owner-client.module');
    const { PAY_ADMIN_OWNER_CLIENT } = await import('../common/ports/pay-admin-owner-port');
    expect(Reflect.getMetadata('imports', PayModule)).toEqual([ProvidersModule]);
    expect(Reflect.getMetadata('imports', CommissionsModule)).toEqual([OutboxModule]);
    const payExports = Reflect.getMetadata('exports', PayModule) as unknown[];
    const commExports = Reflect.getMetadata('exports', CommissionsModule) as unknown[];
    expect(payExports).toEqual(expect.arrayContaining([PayWebhookInboxService, PspConfigService]));
    expect(commExports).toEqual(expect.arrayContaining([MarketplaceCommissionService]));
    expect(payExports).not.toContain(PAY_ADMIN_OWNER_CLIENT);
    expect(commExports).not.toContain(PAY_ADMIN_OWNER_CLIENT);
    for (const m of [PayModule, CommissionsModule]) {
      expect(Reflect.getMetadata('imports', m)).not.toContain(PayAdminOwnerClientModule);
      const providers = Reflect.getMetadata('providers', m) as unknown[];
      expect(providers.some((p) => typeof p === 'symbol' || (p as { provide?: unknown } | null)?.provide === PAY_ADMIN_OWNER_CLIENT)).toBe(false);
    }
  });

  it('T-29 no secret-like key in any projected result or HTTP error body (recursive key scan)', async () => {
    const { assertPayAdminOwnerResult } = await import('../common/ports/pay-admin-owner-port');
    const dirty = metaRow({ secretToken: 'x', hmac: 'y', apiKey: 'z', eventEnc: 'c', rawEnc: 'r', payload: 'p' });
    const projectedList = assertPayAdminOwnerResult('payWebhookInboxList', [dirty]) as Array<Q>;
    for (const k of collectKeys(projectedList)) expect(k).not.toMatch(SECRET_KEY_RE);
    for (const k of collectKeys(projectedList)) expect(META_KEYS).toContain(k);

    const settings = await new PspConfigService(makePspPrisma([]).prisma as never).view('EG');
    const projectedSettings = assertPayAdminOwnerResult('pspSettingsView', settings) as Q[];
    for (const k of collectKeys(projectedSettings)) expect(k).not.toMatch(SECRET_KEY_RE);

    const rules = await new MarketplaceCommissionService(makeCommissionPrisma().prisma as never).list('EG');
    const projectedRules = assertPayAdminOwnerResult('marketplaceCommissionRules', rules) as Q;
    for (const k of collectKeys(projectedRules)) expect(k).not.toMatch(SECRET_KEY_RE);

    process.env[REMOTE_KEY] = 'true';
    const client = {
      payWebhookInboxList: async () => { throw new PortUnavailableError('PORT_TIMEOUT'); },
      payWebhookInboxDrain: async () => { throw new PortUnavailableError('PORT_TIMEOUT'); },
      pspSettingsView: async () => { throw new PortUnavailableError('PORT_TIMEOUT'); },
      marketplaceCommissionRules: async () => { throw new PortUnavailableError('PORT_TIMEOUT'); },
    };
    const psp = new PspConfigService(makePspPrisma().prisma as never, client as never);
    const http = filterBody(await rejectionOf(psp.view('EG')));
    expect(http.status).toBe(503);
    for (const k of collectKeys(http.body)) expect(k).not.toMatch(SECRET_KEY_RE);
  });
});

function stubModule(name: string) {
  @Global()
  @Module({})
  class S {}
  Object.defineProperty(S, 'name', { value: name });
  return S;
}

function stubPrismaModule(prismaStub: unknown, extraTokens: InjectionToken[] = []) {
  const providers = [{ provide: PrismaService, useValue: prismaStub }, ...extraTokens.map((t) => ({ provide: t, useValue: {} }))];
  @Global()
  @Module({ providers, exports: providers.map((p) => p.provide) })
  class StubPrismaModule {}
  return StubPrismaModule;
}


describe('pay-admin-owner remote drain caller-limit pin (cursor N3 on PR 241)', () => {
  it('REMOTE drain(10, now) passes { limit: 10 } to the client, never the caller clock, and makes 0 local Prisma calls', async () => {
    const key = 'SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE';
    const prev = process.env[key];
    try {
      process.env[key] = 'true';
      const payWebhookInboxDrain = jest.fn(async (_input?: Record<string, unknown>) => ({ processed: 1, failed: 0, dead: 0 }));
      const client = { payWebhookInboxDrain };
      const updateMany = jest.fn(async () => ({ count: 0 }));
      const findMany = jest.fn(async () => []);
      const prisma = { payWebhookInbox: { updateMany, findMany } };
      const inbox = new PayWebhookInboxService(prisma as never, {} as never, client as never);
      const out = await inbox.drain(10, new Date('2026-01-01T00:00:00.000Z'));
      expect(out).toEqual({ processed: 1, failed: 0, dead: 0 });
      expect(payWebhookInboxDrain).toHaveBeenCalledTimes(1);
      expect(payWebhookInboxDrain).toHaveBeenCalledWith({ limit: 10 });
      expect(updateMany).not.toHaveBeenCalled();
      expect(findMany).not.toHaveBeenCalled();
    } finally {
      if (prev === undefined) delete process.env[key]; else process.env[key] = prev;
    }
  });
});
