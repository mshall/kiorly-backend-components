/**
 * P12-02-1 (backend-components): the notify route step, the installer and the shared timer guards.
 * Synthetic data only; no real messages, no provider, no database and no network beyond a loopback fixture owner.
 * Red-first: this file was written before src/service-ports/notify-route.ts existed.
 */
import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { ApiError } from '../common/errors';
import { assertPortTransportConfig, isPortRemote } from '../common/ports/port-config';
import { PORT_DEFS } from '../common/ports/port-definitions';
import { PortError, PortUnavailableError } from './port-contract';
import { PortClients } from './port-clients';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { PortServerController } from './port-server';
import { HttpPortTransport } from './http-port-transport';
import { SharedPortHandlers } from './shared-port-handlers';
import { ServicePortsModule } from './service-ports.module';
import { EngagementService, TEMPLATES } from '../engagement/engagement-public';
import { MessagingHub } from '../messaging/messaging-public';
import { installNotifyRoute, NotifyRouteInstaller, NOTIFY_ROUTE_DENIED, NOTIFY_ROUTE_ERROR } from './notify-route';
import * as pub from './service-ports-public';

const SECRET = 'p12-02-1-unit-pair-secret-0123456789abcdef';

// ───────────────────────────── env helper: every test leaves process.env as it found it ─────────────────────────────
const savedEnv: Array<[string, string | undefined]> = [];
function setEnv(vars: Record<string, string | undefined>) {
  for (const [k, v] of Object.entries(vars)) {
    if (!savedEnv.some(([sk]) => sk === k)) savedEnv.push([k, process.env[k]]);
    if (v === undefined) delete process.env[k]; else process.env[k] = v;
  }
}
function restoreEnv() {
  while (savedEnv.length) { const [k, v] = savedEnv.pop()!; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
}
afterEach(() => { restoreEnv(); jest.restoreAllMocks(); });

// ───────────────────────────── the caller-side object under test (a real EngagementService instance shape) ─────────────────────────────
function callerWithSpies() {
  const local = {
    notify: jest.fn(async () => ['local_notify']),
    deliver: jest.fn(async () => 'LOCAL_DELIVER'),
    processDue: jest.fn(async () => ({ processed: 0 })),
    cancelBookingMessages: jest.fn(async () => ({ count: 1 })),
  };
  const caller: any = Object.create(EngagementService.prototype);
  Object.assign(caller, local);
  caller.deliveryGuards = [];
  return { caller: caller as EngagementService & Record<string, any>, local };
}
function scriptedClients(send: jest.Mock, env: Record<string, string | undefined> = { SEPARATION_PORT_NOTIFY_REMOTE: 'true' }) {
  return { env, get: jest.fn(() => ({ send })) } as unknown as PortClients;
}

// ───────────────────────────── the fixture owner: real SharedPortHandlers + real EngagementService.notify over an in-memory Prisma double ─────────────────────────────
// The real MessagingHub writes one MessageLog row per non-INAPP channel when deliver() reaches HubChannelAdapter.send; the deliver double below records exactly
// that one row per non-INAPP channel delivery (the hub's own create is covered by src/messaging/hub-logbody.unit.spec.ts). Everything before delivery (validation,
// dedupeKey:<channel> domain dedupe, message rows, scheduledFor, channels/exact, template id, params) is the real EngagementService.notify.
interface OwnerRow { id: string; sub: string; channel: string; templateId: string; status: string; dedupeKey: string; scheduledFor: Date; [key: string]: unknown }
function ownerFixture() {
  const messages: OwnerRow[] = [];
  const logs: Array<{ channel: string; messageId: string; dedupeKey: string }> = [];
  let seq = 0;
  const prisma: any = {
    message: {
      findUnique: async ({ where }: any) => messages.find((m) => (where.dedupeKey !== undefined ? m.dedupeKey === where.dedupeKey : m.id === where.id)) ?? null,
      create: async ({ data }: any) => {
        if (messages.some((m) => m.dedupeKey === data.dedupeKey)) throw Object.assign(new Error('Unique constraint failed'), { code: 'P2002', meta: { driverAdapterError: { cause: { constraint: { index: 'Message_dedupeKey_key' } } } } });
        const row: OwnerRow = { id: `msg_${++seq}`, status: 'SCHEDULED', ...data, scheduledFor: data.scheduledFor ?? new Date() } as OwnerRow;
        messages.push(row);
        return row;
      },
    },
  };
  const raw: any = Object.create(EngagementService.prototype);
  raw.prisma = prisma;
  raw.patients = { profileBySub: async (sub: string) => ({ sub, preferredLocale: 'en', market: 'EG', phone: '+201000000001', email: 'person@example.invalid' }) };
  raw.deliver = async (id: string) => {
    const m = messages.find((x) => x.id === id);
    if (!m) return 'MISSING';
    if (m.status !== 'SCHEDULED') return m.status;
    if (m.channel !== 'INAPP') logs.push({ channel: m.channel, messageId: m.id, dedupeKey: m.dedupeKey });
    m.status = 'SENT';
    return 'SENT';
  };
  return { raw, engagement: raw as EngagementService, messages, logs };
}

/** Real PortServerController behind a thin node:http adapter (the controller only needs rawBody, headers, status().json()). */
async function serveOwner(registry: PortRegistry) {
  setEnv({ SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_NOTIFY_SERVE: 'true', SEPARATION_PORT_CALLER: 'marketplace', SEPARATION_PORT_ALLOWED_CALLERS: undefined });
  const controller = new PortServerController(registry, new MemoryPortStateStore());
  const requests: Array<{ op: string; key?: string }> = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (b) => chunks.push(b));
    req.on('end', async () => {
      const m = /^\/api\/v1\/internal\/ports\/([a-z-]+)\/([A-Za-z]+)$/.exec(req.url ?? '');
      if (m) requests.push({ op: m[2]!, key: req.headers['idempotency-key']?.toString() });
      const out = { status: (code: number) => ({ json: (b: unknown) => { res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)); } }), setHeader: () => undefined };
      await controller.handle(m![1]!, m![2]!, { rawBody: Buffer.concat(chunks), headers: req.headers, body: undefined }, out as never);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { url, requests, close: () => new Promise<void>((r) => server.close(() => r())) };
}

function remoteClients(url: string) {
  const env = { SEPARATION_PORT_NOTIFY_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace' };
  const transport = new HttpPortTransport({ env, retryBudget: false, retries: 0, sleep: async () => undefined });
  const clients = new PortClients(new PortRegistry(), new MemoryPortStateStore(), transport);
  clients.env = env;
  return clients;
}
/** The in-process adapter of the same port: the registered handler runs in process through execIdempotent (no transport). */
function inProcessClients(registry: PortRegistry) {
  const transport = { call: jest.fn(async () => { throw new Error('the transport must not be used by the in-process adapter'); }) } as unknown as HttpPortTransport;
  const clients = new PortClients(registry, new MemoryPortStateStore(), transport);
  clients.env = {};
  return clients;
}

type Mode = 'in-process' | 'signed HTTP';
async function makeRig(mode: Mode) {
  const owner = ownerFixture();
  const origNotify = owner.raw.notify.bind(owner.raw);
  const notifySpy = jest.fn(origNotify);
  owner.raw.notify = notifySpy;
  const registry = new PortRegistry();
  new SharedPortHandlers(registry, {} as never, {} as never, {} as never, owner.engagement).onModuleInit();
  let clients: PortClients;
  let wire: Awaited<ReturnType<typeof serveOwner>> | undefined;
  if (mode === 'signed HTTP') { wire = await serveOwner(registry); clients = remoteClients(wire.url); } else clients = inProcessClients(registry);
  const { caller, local } = callerWithSpies();
  const installed = installNotifyRoute(caller, clients);
  return { owner, registry, clients, caller, local, installed, notifySpy, wire, close: wire ? wire.close : async () => undefined };
}

// ───────────────────────────── 1. default LOCAL and the installer gate ─────────────────────────────
describe('P12-02-1 default-OFF gate and NotifyRouteInstaller', () => {
  const clientsFor = (env: Record<string, string | undefined>) => {
    const send = jest.fn(async () => ({ messageIds: ['m_port'] }));
    return { send, get: jest.fn(() => ({ send })), env } as unknown as PortClients & { send: jest.Mock };
  };

  it('LOCAL default (unset or false): installs nothing, the original notify runs, the port is never consulted', async () => {
    const envs = [{}, { SEPARATION_PORT_NOTIFY_REMOTE: 'false' }, { SEPARATION_PORT_NOTIFY_REMOTE: '  ' }, { SEPARATION_PORT_NOTIFY_REMOTE: 'false', KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' }];
    for (const env of envs) {
      const { caller, local } = callerWithSpies();
      const clients = clientsFor(env);
      const installer = new NotifyRouteInstaller(caller as never, clients as never);
      installer.onApplicationBootstrap();
      expect(installer.installed).toBeUndefined();
      expect((clients as any).get).not.toHaveBeenCalled();
      await expect(caller.notify('sub_1', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_local' })).resolves.toEqual(['local_notify']);
      expect(local.notify).toHaveBeenCalledTimes(1);
      expect(await caller.deliver('m_1')).toBe('LOCAL_DELIVER');
    }
  });

  it('REMOTE (SEPARATION_PORT_NOTIFY_REMOTE=true): installs the route once and notify goes to the port client, the original never runs', async () => {
    const { caller, local } = callerWithSpies();
    const clients = clientsFor({ SEPARATION_PORT_NOTIFY_REMOTE: 'true' });
    const installer = new NotifyRouteInstaller(caller as never, clients as never);
    installer.onApplicationBootstrap();
    expect(installer.installed).toMatchObject({ routed: ['notify'], denied: [...NOTIFY_ROUTE_DENIED] });
    expect((clients as any).get).toHaveBeenCalledTimes(1);
    expect((clients as any).get).toHaveBeenCalledWith('notify');
    await expect(caller.notify('sub_1', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_remote' })).resolves.toEqual(['m_port']);
    expect(clients.send).toHaveBeenCalledTimes(1);
    expect(clients.send).toHaveBeenCalledWith({ sub: 'sub_1', kind: 'REVIEW_INVITATION', dedupeKey: 'k_remote' }, { idempotencyKey: 'k_remote' });
    expect(local.notify).not.toHaveBeenCalled();
  });

  it('the global http switch installs the route for the marketplace role, but not when this process serves notify', async () => {
    for (const [env, expected] of [
      [{ KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' }, true],
      [{ KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace', SEPARATION_PORT_NOTIFY_SERVE: 'true' }, false],
      [{ KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'provider' }, true],
      [{ KIORLY_PORT_TRANSPORT: 'http' }, true], // role-less http: isPortRemote true, and assertPortTransportConfig refuses that boot (config test below)
    ] as Array<[Record<string, string>, boolean]>) {
      const { caller } = callerWithSpies();
      const clients = clientsFor(env);
      const installer = new NotifyRouteInstaller(caller as never, clients as never);
      installer.onApplicationBootstrap();
      expect(Boolean(installer.installed)).toBe(expected);
    }
  });

  it('isPortRemote notify semantics: explicit false wins over the global switch; unset follows the shared callee rule', () => {
    expect(isPortRemote('notify', {})).toBe(false);
    expect(isPortRemote('notify', { SEPARATION_PORT_NOTIFY_REMOTE: 'false', KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' })).toBe(false);
    expect(isPortRemote('notify', { KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' })).toBe(true);
    expect(isPortRemote('notify', { KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace', SEPARATION_PORT_NOTIFY_SERVE: 'true' })).toBe(false);
    expect(isPortRemote('notify', { KIORLY_PORT_TRANSPORT: 'http' })).toBe(true); // the helper has no role to compare; assertPortTransportConfig refuses a role-less http boot
  });

  it('ServicePortsModule registers NotifyRouteInstaller; the public barrel exports the route API; notify.send is unchanged', () => {
    const providers = (Reflect.getMetadata('providers', ServicePortsModule) ?? []) as unknown[];
    expect(providers).toContain(NotifyRouteInstaller);
    expect(typeof (pub as any).installNotifyRoute).toBe('function');
    expect((pub as any).NotifyRouteInstaller).toBe(NotifyRouteInstaller);
    expect((pub as any).NOTIFY_ROUTE_DENIED).toEqual(['deliver', 'processDue', 'cancelBookingMessages']);
    expect((pub as any).NOTIFY_ROUTE_ERROR).toEqual(NOTIFY_ROUTE_ERROR);
    expect(PORT_DEFS.notify.ops.send).toEqual({ mutating: true, timeoutMs: 5000, durable: true });
    expect(Object.keys(PORT_DEFS.notify.ops).sort()).toEqual(['receiveInbound', 'send', 'sendDirect', 'sendSecure']);
  });
});

// ───────────────────────────── 7. config fail-closed ─────────────────────────────
describe('P12-02-1 config fail-closed for notify REMOTE', () => {
  it('assertPortTransportConfig demands SEPARATION_PEER_SHARED_URL and a 32+ char secret, naming only the missing settings', () => {
    expect(assertPortTransportConfig({})).toEqual([]);
    expect(() => assertPortTransportConfig({ KIORLY_PORT_TRANSPORT: 'http' })).toThrow(/KIORLY_SERVICE_ROLE/); // the monolith has no peer service
    expect(() => assertPortTransportConfig({ SEPARATION_PORT_NOTIFY_REMOTE: 'true' })).toThrow(/SEPARATION_PEER_SHARED_URL.*SEPARATION_PORT_SECRET/);
    let message = '';
    try { assertPortTransportConfig({ SEPARATION_PORT_NOTIFY_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: 'too-short-secret' }); } catch (e) { message = (e as Error).message; }
    expect(message).toMatch(/SEPARATION_PORT_SECRET/);
    expect(message).not.toContain('too-short-secret');
    expect(assertPortTransportConfig({ SEPARATION_PORT_NOTIFY_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: SECRET })).toEqual(['notify']);
  });
});

// ───────────────────────────── route mapping, answers and typed errors (scripted port client) ─────────────────────────────
describe('P12-02-1 installNotifyRoute: payload mapping, messageIds answer, typed errors', () => {
  it('maps every option to the notify.send input and uses o.dedupeKey as the idempotency key', async () => {
    const send = jest.fn(async () => ({ messageIds: ['m_a', 'm_b'] }));
    const { caller, local } = callerWithSpies();
    const installed = installNotifyRoute(caller, scriptedClients(send));
    expect(installed.routed).toEqual(['notify']);
    expect(installed.denied).toEqual(['deliver', 'processDue', 'cancelBookingMessages']);
    const scheduledFor = new Date('2026-12-28T10:15:30.000Z');
    const params = { doctor: 'Dr A' };
    const out = await caller.notify('sub_x', { kind: 'REMINDER_24H', bookingId: 'bk_x', params, scheduledFor, dedupeKey: 'REMINDER_24H:bk_x:1', channels: ['PUSH', 'WHATSAPP'], exact: false });
    expect(out).toEqual(['m_a', 'm_b']);
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith(
      { sub: 'sub_x', kind: 'REMINDER_24H', bookingId: 'bk_x', params, scheduledFor: '2026-12-28T10:15:30.000Z', dedupeKey: 'REMINDER_24H:bk_x:1', channels: ['PUSH', 'WHATSAPP'], exact: false },
      { idempotencyKey: 'REMINDER_24H:bk_x:1' },
    );
    expect(local.notify).not.toHaveBeenCalled();
  });

  it('omits optional fields that were not given (empty bookingId, no params, no schedule, no channels, no exact)', async () => {
    const send = jest.fn(async () => ({ messageIds: ['m_1'] }));
    const { caller } = callerWithSpies();
    installNotifyRoute(caller, scriptedClients(send));
    await expect(caller.notify('sub_x', { kind: 'REVIEW_INVITATION', bookingId: '', dedupeKey: 'k_min_1' })).resolves.toEqual(['m_1']);
    expect(send).toHaveBeenCalledWith({ sub: 'sub_x', kind: 'REVIEW_INVITATION', dedupeKey: 'k_min_1' }, { idempotencyKey: 'k_min_1' });
    expect(Object.keys((send.mock.calls[0] as any[])[0])).toEqual(['sub', 'kind', 'dedupeKey']);
  });

  it('returns [] for the durable queued answer and for any answer without a messageIds array', async () => {
    for (const answer of [{ queued: true, reason: 'PORT_NETWORK' }, {}, null, undefined, { messageIds: 'nope' }]) {
      const send = jest.fn(async () => answer);
      const { caller } = callerWithSpies();
      installNotifyRoute(caller, scriptedClients(send));
      await expect(caller.notify('sub_x', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_queued_1' })).resolves.toEqual([]);
    }
  });

  it('PortUnavailableError -> ApiError 503 NOTIFY_ROUTE_UNAVAILABLE with retrySameKey, reason and uncertain; never an empty success', async () => {
    const send = jest.fn(async () => { throw new PortUnavailableError('PORT_NETWORK', 'down'); });
    const { caller, local } = callerWithSpies();
    installNotifyRoute(caller, scriptedClients(send));
    const err = await caller.notify('sub_x', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_down_1' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 503, code: 'NOTIFY_ROUTE_UNAVAILABLE' });
    expect((err as ApiError).getResponse()).toMatchObject({ code: 'NOTIFY_ROUTE_UNAVAILABLE', retrySameKey: true, reason: 'PORT_NETWORK', uncertain: false });
    expect(local.notify).not.toHaveBeenCalled();
    // a timeout is uncertain
    send.mockRejectedValueOnce(new PortUnavailableError('PORT_TIMEOUT', 'timed out'));
    const err2 = await caller.notify('sub_x', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_down_2' }).catch((e: unknown) => e);
    expect((err2 as ApiError).getResponse()).toMatchObject({ code: 'NOTIFY_ROUTE_UNAVAILABLE', retrySameKey: true, reason: 'PORT_TIMEOUT', uncertain: true });
  });

  it('PortError 4xx keeps its status, code and message (409 IDEMPOTENCY_KEY_REUSED, 400 INVALID_INPUT); unknown errors are rethrown as they are', async () => {
    const send = jest.fn()
      .mockRejectedValueOnce(new PortError(409, 'IDEMPOTENCY_KEY_REUSED', 'same key, different body'))
      .mockRejectedValueOnce(new PortError(400, 'INVALID_INPUT', 'unknown notification kind BAD'))
      .mockRejectedValueOnce(new Error('unexpected'));
    const { caller } = callerWithSpies();
    installNotifyRoute(caller, scriptedClients(send));
    await expect(caller.notify('sub_x', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_1' })).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    const bad = await caller.notify('sub_x', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_2' }).catch((e: unknown) => e);
    expect(bad).toBeInstanceOf(ApiError);
    expect(bad).toMatchObject({ status: 400, code: 'INVALID_INPUT' });
    expect((bad as ApiError).getResponse()).toMatchObject({ code: 'INVALID_INPUT', message: 'unknown notification kind BAD' });
    await expect(caller.notify('sub_x', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_3' })).rejects.toThrow('unexpected');
  });
});

// ───────────────────────────── 8. denied local writes, scheduling helpers, uninstall ─────────────────────────────
describe('P12-02-1 denied local writes, schedule helpers through the port, uninstall', () => {
  it('deliver, processDue and cancelBookingMessages answer typed 503 NOTIFY_ROUTE_NOT_AVAILABLE and the originals never run', async () => {
    const { caller, local } = callerWithSpies();
    const send = jest.fn(async () => ({ messageIds: ['m_1'] }));
    const installed = installNotifyRoute(caller, scriptedClients(send));
    expect(installed.denied).toEqual(['deliver', 'processDue', 'cancelBookingMessages']);
    for (const name of ['deliver', 'processDue', 'cancelBookingMessages'] as const) {
      const p = name === 'deliver' ? caller.deliver('m_1') : name === 'processDue' ? caller.processDue(10) : caller.cancelBookingMessages('bk_1');
      const err = await p.catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 503, code: 'NOTIFY_ROUTE_NOT_AVAILABLE' });
      expect((err as Error).message).toContain(name);
      expect((err as ApiError).getResponse()).toMatchObject({ code: 'NOTIFY_ROUTE_NOT_AVAILABLE' });
    }
    expect(local.deliver).not.toHaveBeenCalled();
    expect(local.processDue).not.toHaveBeenCalled();
    expect(local.cancelBookingMessages).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('scheduleReviewInvite and scheduleBookingReminders go through the patched notify (the port), never doing local work', async () => {
    const { caller, local } = callerWithSpies();
    const send = jest.fn(async () => ({ messageIds: ['m_sched'] }));
    installNotifyRoute(caller, scriptedClients(send));
    const completedAt = new Date('2026-12-28T08:00:00.000Z');
    const rid = await caller.scheduleReviewInvite({ id: 'bk_1', sub: 'sub_r' }, { doctor: 'Dr A' }, completedAt);
    expect(rid).toEqual(['m_sched']);
    expect((send.mock.calls[0] as any[])[0]).toEqual({ sub: 'sub_r', kind: 'REVIEW_INVITATION', bookingId: 'bk_1', params: { doctor: 'Dr A' }, scheduledFor: '2026-12-28T10:00:00.000Z', dedupeKey: 'REVIEW_INVITATION:bk_1' });
    expect((send.mock.calls[0] as any[])[1]).toEqual({ idempotencyKey: 'REVIEW_INVITATION:bk_1' });

    const startsAt = new Date(Date.now() + 48 * 3600_000);
    await caller.scheduleBookingReminders({ id: 'bk_2', sub: 'sub_r', startsAt }, { doctor: 'Dr A' });
    expect(send.mock.calls.length).toBe(3);
    expect((send.mock.calls[1] as any[])[0]).toMatchObject({ sub: 'sub_r', kind: 'REMINDER_24H', bookingId: 'bk_2', scheduledFor: new Date(startsAt.getTime() - 24 * 3600_000).toISOString(), dedupeKey: `REMINDER_24H:bk_2:${startsAt.getTime()}` });
    expect((send.mock.calls[2] as any[])[0]).toMatchObject({ sub: 'sub_r', kind: 'REMINDER_2H', bookingId: 'bk_2', scheduledFor: new Date(startsAt.getTime() - 2 * 3600_000).toISOString(), dedupeKey: `REMINDER_2H:bk_2:${startsAt.getTime()}` });
    expect(local.notify).not.toHaveBeenCalled();
  });

  it('registerDeliveryGuard keeps its signature and is not denied (known gap: a guard registered here does not run at the owner)', () => {
    const { caller } = callerWithSpies();
    installNotifyRoute(caller, scriptedClients(jest.fn(async () => ({ messageIds: [] }))));
    expect(() => caller.registerDeliveryGuard(async () => null)).not.toThrow();
    expect((caller as any).deliveryGuards).toHaveLength(1);
  });

  it('uninstall restores every original method (own properties come back, prototype methods are deleted again)', async () => {
    const { caller, local } = callerWithSpies();
    const send = jest.fn(async () => ({ messageIds: ['m_1'] }));
    const installed = installNotifyRoute(caller, scriptedClients(send));
    installed.uninstall();
    await expect(caller.notify('sub_x', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_1' })).resolves.toEqual(['local_notify']);
    expect(await caller.deliver('m_1')).toBe('LOCAL_DELIVER');
    expect(await caller.processDue(1)).toEqual({ processed: 0 });
    expect(await caller.cancelBookingMessages('bk_1')).toEqual({ count: 1 });
    expect(send).not.toHaveBeenCalled();
    expect(local.notify).toHaveBeenCalledTimes(1);

    // A prototype-only target: after uninstall the method is an own-property-free prototype method again.
    const proto: any = Object.create(EngagementService.prototype);
    const inst2 = installNotifyRoute(proto, scriptedClients(jest.fn(async () => ({ messageIds: ['m_2'] }))));
    expect(Object.prototype.hasOwnProperty.call(proto, 'deliver')).toBe(true);
    inst2.uninstall();
    expect(Object.prototype.hasOwnProperty.call(proto, 'deliver')).toBe(false);
    expect(proto.deliver).toBe(EngagementService.prototype.deliver);
    expect(proto.processDue).toBe(EngagementService.prototype.processDue);
  });
});

// ───────────────────────────── 2 + 3. real fixture owner: field survival, idempotency matrix, domain dedupe, INAPP ─────────────────────────────
describe.each([['in-process'], ['signed HTTP']] as Array<[Mode]>)('P12-02-1 notify route against the fixture owner (%s)', (mode) => {
  it('REMOTE contract: every input field survives to the owner and the answer is the messageIds array', async () => {
    const r = await makeRig(mode);
    try {
      const scheduledFor = new Date(Date.now() + 3600_000);
      const params = { doctor: 'Dr A' };
      const ids = await r.caller.notify('sub_synth_1', { kind: 'REVIEW_INVITATION', bookingId: 'bk_1', params, scheduledFor, dedupeKey: 'REVIEW_INVITATION:bk_1', channels: ['PUSH'], exact: true });
      expect(Array.isArray(ids)).toBe(true);
      expect(ids).toHaveLength(1);
      expect(ids[0]).toBe(r.owner.messages[0].id);
      expect(r.notifySpy).toHaveBeenCalledTimes(1);
      expect(r.notifySpy).toHaveBeenCalledWith('sub_synth_1', { kind: 'REVIEW_INVITATION', bookingId: 'bk_1', params, scheduledFor, dedupeKey: 'REVIEW_INVITATION:bk_1', channels: ['PUSH'], exact: true });
      expect(r.owner.messages).toHaveLength(1);
      expect(r.owner.messages[0]).toMatchObject({ sub: 'sub_synth_1', channel: 'PUSH', bookingId: 'bk_1', dedupeKey: 'REVIEW_INVITATION:bk_1:PUSH', status: 'SCHEDULED' });
      expect(r.owner.logs).toHaveLength(0); // scheduled for later: no delivery attempt yet
      expect(r.local.notify).not.toHaveBeenCalled();
      if (mode === 'signed HTTP') expect(r.wire!.requests).toEqual([expect.objectContaining({ op: 'send', key: 'REVIEW_INVITATION:bk_1' })]);
    } finally { await r.close(); }
  });

  it('same key + same body twice -> same messageIds, one Message per channel, one MessageLog per non-INAPP channel, zero additional rows on replay', async () => {
    const r = await makeRig(mode);
    try {
      const o = { kind: 'REVIEW_INVITATION' as const, dedupeKey: 'LAB_RESULT_RELEASED:rec_1:1', params: { doctor: 'Dr A' } };
      const a = await r.caller.notify('sub_1', o);
      expect(a).toHaveLength(3); // default channels: INAPP + WHATSAPP + PUSH
      expect(r.owner.messages.map((m) => m.channel).sort()).toEqual(['INAPP', 'PUSH', 'WHATSAPP']);
      expect(r.owner.logs.map((l) => l.channel).sort()).toEqual(['PUSH', 'WHATSAPP']); // one MessageLog per non-INAPP channel; none for INAPP
      const b = await r.caller.notify('sub_1', { ...o });
      expect(b).toEqual(a);
      expect(r.owner.messages).toHaveLength(3);
      expect(r.owner.logs).toHaveLength(2);
      expect(r.notifySpy).toHaveBeenCalledTimes(1); // the replay never ran the owner handler again
    } finally { await r.close(); }
  });

  it('same key + different body -> 409 IDEMPOTENCY_KEY_REUSED and no second owner run', async () => {
    const r = await makeRig(mode);
    try {
      const a = await r.caller.notify('sub_1', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_conflict_1', params: { doctor: 'Dr A' } });
      expect(a.length).toBeGreaterThan(0);
      const before = r.owner.messages.length;
      const err = await r.caller.notify('sub_1', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_conflict_1', params: { doctor: 'Dr B' } }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
      expect(r.owner.messages).toHaveLength(before);
      expect(r.notifySpy).toHaveBeenCalledTimes(1);
    } finally { await r.close(); }
  });

  it('same base dedupeKey with a NEW port key is caught by the domain dedupe: empty messageIds, zero new rows', async () => {
    const r = await makeRig(mode);
    try {
      const a = await r.caller.notify('sub_1', { kind: 'REVIEW_INVITATION', dedupeKey: 'domain_dedupe_1', params: { doctor: 'Dr A' } });
      expect(a).toHaveLength(3);
      const again = await r.clients.get('notify').send({ sub: 'sub_1', kind: 'REVIEW_INVITATION', params: { doctor: 'Dr A' }, dedupeKey: 'domain_dedupe_1' }, { idempotencyKey: 'another-port-key-1' });
      expect(again).toEqual({ messageIds: [] });
      expect(r.owner.messages).toHaveLength(3);
      expect(r.owner.logs).toHaveLength(2);
      expect(r.notifySpy).toHaveBeenCalledTimes(2); // the handler ran (new port key), the domain skipped every channel
    } finally { await r.close(); }
  });

  it('an INAPP-only send creates zero MessageLog rows', async () => {
    const r = await makeRig(mode);
    try {
      const ids = await r.caller.notify('sub_1', { kind: 'REVIEW_INVITATION', dedupeKey: 'inapp_only_1', channels: ['INAPP'], exact: true });
      expect(ids).toHaveLength(1);
      expect(r.owner.messages.map((m) => m.channel)).toEqual(['INAPP']);
      expect(r.owner.logs).toHaveLength(0);
    } finally { await r.close(); }
  });

  it('a bad kind is stopped by the owner handler validation: 400 INVALID_INPUT typed, no Message row, the handler never runs notify', async () => {
    const r = await makeRig(mode);
    try {
      const err = await r.caller.notify('sub_1', { kind: 'NOT_A_TEMPLATE' as never, dedupeKey: 'bad_kind_1' }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(ApiError);
      expect(err).toMatchObject({ status: 400, code: 'INVALID_INPUT' });
      expect((err as ApiError).getResponse()).toMatchObject({ code: 'INVALID_INPUT', message: 'unknown notification kind NOT_A_TEMPLATE' });
      expect(r.owner.messages).toHaveLength(0);
      expect(r.owner.logs).toHaveLength(0);
      expect(r.notifySpy).not.toHaveBeenCalled();
    } finally { await r.close(); }
  });
});

// ───────────────────────────── 6. owner unavailable: durable queue and retry ─────────────────────────────
describe('P12-02-1 owner unavailable: durable queue with the same key, never a local fallback', () => {
  function outboxDouble() {
    const handlers = new Map<string, (ev: any) => Promise<void>>();
    const enqueued: any[] = [];
    const outbox: any = {
      register: (type: string, h: (ev: any) => Promise<void>) => { handlers.set(type, h); },
      enqueue: async (_client: unknown, e: any) => { enqueued.push(e); return { id: 'ob_1', ...e }; },
    };
    return { outbox, handlers, enqueued };
  }

  it('owner down -> route returns [], the input is queued as svc.port.notify.send under the same key, nothing is written locally; after recovery one retry creates one set and a replay adds none', async () => {
    const owner = ownerFixture();
    const origNotify = owner.raw.notify.bind(owner.raw);
    const notifySpy = jest.fn(origNotify);
    owner.raw.notify = notifySpy;
    const registry = new PortRegistry();
    new SharedPortHandlers(registry, {} as never, {} as never, {} as never, owner.engagement).onModuleInit();
    const wire = await serveOwner(registry);
    try {
      const env = { SEPARATION_PORT_NOTIFY_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: wire.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace' };
      const real = new HttpPortTransport({ env, retryBudget: false, retries: 0, sleep: async () => undefined });
      let up = false;
      const transport = { call: (...a: any[]) => (up ? (real.call as any)(...a) : Promise.reject(new PortUnavailableError('PORT_NETWORK', 'down'))) } as unknown as HttpPortTransport;
      const { outbox, handlers, enqueued } = outboxDouble();
      const clients = new PortClients(new PortRegistry(), new MemoryPortStateStore(), transport, outbox, {} as any);
      clients.env = env;
      clients.onModuleInit();
      const { caller, local } = callerWithSpies();
      installNotifyRoute(caller, clients);

      const ids = await caller.notify('sub_q', { kind: 'REVIEW_INVITATION', dedupeKey: 'queue_key_1', bookingId: 'bk_q', params: { doctor: 'Dr A' } });
      expect(ids).toEqual([]);
      expect(local.notify).not.toHaveBeenCalled();
      expect(owner.messages).toHaveLength(0); // zero owner rows while the owner is down
      expect(enqueued).toHaveLength(1);
      expect(enqueued[0]).toEqual({
        type: 'svc.port.notify.send', aggregateType: 'ServicePort', aggregateId: 'queue_key_1', dedupeKey: 'svc.port:notify.send:queue_key_1',
        payload: { key: 'queue_key_1', input: { sub: 'sub_q', kind: 'REVIEW_INVITATION', bookingId: 'bk_q', params: { doctor: 'Dr A' }, dedupeKey: 'queue_key_1' } },
      });
      const send = handlers.get('svc.port.notify.send');
      expect(typeof send).toBe('function');

      up = true;
      await send!({ payload: enqueued[0].payload });
      expect(owner.messages).toHaveLength(3);
      expect(owner.logs).toHaveLength(2);
      expect(notifySpy).toHaveBeenCalledTimes(1);
      await send!({ payload: enqueued[0].payload }); // the relay tries again after a lost ack
      expect(owner.messages).toHaveLength(3);
      expect(owner.logs).toHaveLength(2);
      expect(notifySpy).toHaveBeenCalledTimes(1); // same key at the owner: replay, not a second set
    } finally { await wire.close(); }
  });

  it('with no outbox in this context a port failure becomes typed 503 NOTIFY_ROUTE_UNAVAILABLE, never [] and never a local send', async () => {
    const transport = { call: jest.fn(async () => { throw new PortUnavailableError('PORT_TIMEOUT', 'timed out'); }) } as unknown as HttpPortTransport;
    const clients = new PortClients(new PortRegistry(), new MemoryPortStateStore(), transport);
    clients.env = { SEPARATION_PORT_NOTIFY_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: SECRET };
    const { caller, local } = callerWithSpies();
    installNotifyRoute(caller, clients);
    const err = await caller.notify('sub_q', { kind: 'REVIEW_INVITATION', dedupeKey: 'k_down_no_outbox' }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 503, code: 'NOTIFY_ROUTE_UNAVAILABLE' });
    expect((err as ApiError).getResponse()).toMatchObject({ reason: 'PORT_TIMEOUT', retrySameKey: true, uncertain: true });
    expect(local.notify).not.toHaveBeenCalled();
  });
});

// ───────────────────────────── 9. timer guards in REMOTE mode (real onModuleInit methods) ─────────────────────────────
describe('P12-02-1 timer guards: no EngagementService or MessagingHub interval in REMOTE mode; the owner and LOCAL keep today\'s timers', () => {
  const ENV_KEYS = ['JOBS_ENABLED', 'SEPARATION_PORT_NOTIFY_REMOTE', 'SEPARATION_PORT_NOTIFY_SERVE', 'KIORLY_PORT_TRANSPORT', 'KIORLY_SERVICE_ROLE'] as const;
  beforeEach(() => { for (const k of ENV_KEYS) setEnv({ [k]: undefined }); });

  it('EngagementService.onModuleInit: REMOTE + JOBS_ENABLED=true arms no interval (templates still load); LOCAL and SERVE arm the 60 s timer', () => {
    const mk = () => {
      const load = jest.fn();
      const svc: any = Object.create(EngagementService.prototype);
      svc.hub = { waTemplates: { load } };
      return { svc, load };
    };
    const spy = jest.spyOn(globalThis, 'setInterval');

    // REMOTE: the marketplace business process, jobs enabled
    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_REMOTE: 'true' });
    const remote = mk();
    remote.svc.onModuleInit();
    expect(remote.load).toHaveBeenCalledWith(TEMPLATES);
    expect(spy).not.toHaveBeenCalled();
    expect(remote.svc.timer).toBeUndefined();

    // REMOTE via the global http switch for the marketplace role: same guard
    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_REMOTE: undefined, KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' });
    const viaGlobal = mk();
    viaGlobal.svc.onModuleInit();
    expect(viaGlobal.svc.timer).toBeUndefined();
    expect(spy).not.toHaveBeenCalled();

    // explicit false wins over the global switch: local timers as today
    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_REMOTE: 'false', KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' });
    const explicitLocal = mk();
    explicitLocal.svc.onModuleInit();
    expect(spy).toHaveBeenCalledTimes(1);
    expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 60_000);
    expect(explicitLocal.svc.timer).toBeDefined();
    explicitLocal.svc.onModuleDestroy();

    // LOCAL default (flag unset)
    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_REMOTE: undefined, KIORLY_PORT_TRANSPORT: undefined, KIORLY_SERVICE_ROLE: undefined });
    const local = mk();
    local.svc.onModuleInit();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenLastCalledWith(expect.any(Function), 60_000);
    expect(local.svc.timer).toBeDefined();
    local.svc.onModuleDestroy();

    // the owner (SERVE=true, remote flag absent) keeps the timer
    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_SERVE: 'true' });
    const ownerInst = mk();
    ownerInst.svc.onModuleInit();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(ownerInst.svc.timer).toBeDefined();
    ownerInst.svc.onModuleDestroy();

    // jobs disabled still means no timer
    setEnv({ JOBS_ENABLED: 'false', SEPARATION_PORT_NOTIFY_SERVE: undefined, SEPARATION_PORT_NOTIFY_REMOTE: undefined });
    const noJobs = mk();
    noJobs.svc.onModuleInit();
    expect(spy).toHaveBeenCalledTimes(3);
    expect(noJobs.svc.timer).toBeUndefined();
  });

  it('MessagingHub.onModuleInit: REMOTE + JOBS_ENABLED=true arms neither the 5 s simulate timer nor the 15 min receipt sweep; LOCAL and SERVE arm both', () => {
    const spy = jest.spyOn(globalThis, 'setInterval');
    const mk = () => { const hub: any = Object.create(MessagingHub.prototype); return hub; };

    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_REMOTE: 'true' });
    const remote = mk();
    remote.onModuleInit();
    expect(spy).not.toHaveBeenCalled();
    expect(remote.timer).toBeUndefined();
    expect(remote.receiptTimer).toBeUndefined();

    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_REMOTE: undefined, KIORLY_PORT_TRANSPORT: 'http', KIORLY_SERVICE_ROLE: 'marketplace' });
    const viaGlobal = mk();
    viaGlobal.onModuleInit();
    expect(spy).not.toHaveBeenCalled();

    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_REMOTE: 'false', KIORLY_PORT_TRANSPORT: undefined, KIORLY_SERVICE_ROLE: undefined });
    const local = mk();
    local.onModuleInit();
    expect(spy).toHaveBeenCalledTimes(2);
    expect(spy).toHaveBeenCalledWith(expect.any(Function), 5_000);
    expect(spy).toHaveBeenCalledWith(expect.any(Function), 15 * 60_000);
    expect(local.timer).toBeDefined();
    expect(local.receiptTimer).toBeDefined();
    local.onModuleDestroy();

    setEnv({ JOBS_ENABLED: 'true', SEPARATION_PORT_NOTIFY_SERVE: 'true' });
    const ownerInst = mk();
    ownerInst.onModuleInit();
    expect(spy).toHaveBeenCalledTimes(4);
    expect(ownerInst.timer).toBeDefined();
    expect(ownerInst.receiptTimer).toBeDefined();
    ownerInst.onModuleDestroy();

    setEnv({ JOBS_ENABLED: 'false', SEPARATION_PORT_NOTIFY_SERVE: undefined });
    const noJobs = mk();
    noJobs.onModuleInit();
    expect(spy).toHaveBeenCalledTimes(4);
    expect(noJobs.timer).toBeUndefined();
  });
});
