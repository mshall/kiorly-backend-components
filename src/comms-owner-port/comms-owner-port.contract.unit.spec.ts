import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { HttpPortTransport } from '../service-ports/http-port-transport';
import { PortRegistry } from '../service-ports/port-registry';
import { MemoryPortStateStore } from '../service-ports/port-state-store';
import { PortServerController } from '../service-ports/port-server';
import { PORT_DEFS } from '../common/ports/port-definitions';
import {
  COMMS_LIMITS, COMMS_OWNER_OPS, COMMS_OWNER_PORT_NAME, COMMS_REQUEUE_PREFIXES, CommsOwnerPortError, assertCommsOwnerCall, commsOwnerKey, commsOwnerPortMode, countRecentFailClosed, readPreferenceFailClosed, type CommsOwnerPort,
} from '../common/ports/comms-owner-port';
import { LocalCommsOwnerPort, PrismaCommsOwnerStore, type CommsOwnerEngagement, type CommsOwnerPrisma, type DeviceTokenRow, type MessageRow, type PreferenceRow, type SuppressionRow } from './local-comms-owner-port';
import { CommsOwnerPortHandlers } from './comms-owner-port-handlers';
import { CommsOwnerPortModule, assertCommsOwnerPortConfig } from './comms-owner-port.module';
import { RemoteCommsOwnerPort, commsOwnerHttpError } from './remote-comms-owner-port';

/**
 * CommsOwnerPort CONTRACT (W771, G2): one suite run against the LOCAL port in process AND against the REMOTE client over the REAL port server (PortServerController: signature, nonce, caller allow-list, idempotent
 * execution, handlers), on synthetic ids only. The owner is a fake Prisma behind the real PrismaCommsOwnerStore, so the three moved queries are tested as they are written.
 */
const SECRET = 'w771-test-pair-secret-0123456789abcdef-0123';
type Row = MessageRow & { dedupeKey: string; templateId: string; readAt: Date | null; scheduledFor?: Date | null; reason?: string | null };
const T0 = Date.now();
const ago = (ms: number) => new Date(T0 - ms);
const H = 3600_000;
const NOW = () => new Date().toISOString();

/** Evaluates the where shapes the store uses (equality, { not }, { in }, { gte }, { startsWith }); anything else throws, so a new query shape cannot slip in untested. */
function matches(row: Record<string, unknown>, where: Record<string, unknown>): boolean {
  return Object.entries(where).every(([k, w]) => {
    const v = row[k];
    if (w && typeof w === 'object' && !(w instanceof Date)) {
      const o = w as Record<string, unknown>; const keys = Object.keys(o);
      if (keys.length !== 1) throw new Error(`unsupported where on ${k}`);
      if ('not' in o) return v !== o.not;
      if ('in' in o) return (o.in as unknown[]).includes(v);
      if ('gte' in o) return v instanceof Date && v.getTime() >= (o.gte as Date).getTime();
      if ('startsWith' in o) return typeof v === 'string' && v.startsWith(o.startsWith as string);
      throw new Error(`unsupported where on ${k}`);
    }
    return v === w;
  });
}
class Owner {
  messages: Row[] = []; prefs: Array<PreferenceRow & { sub: string }> = []; delivered: string[] = []; calls: Record<string, number> = {};
  templates: Array<{ key: string; version: number; status: string; subjectEn: string | null; subjectAr: string | null; textEn: string; textAr: string }> = [];
  suppressions: SuppressionRow[] = [];
  devices: DeviceTokenRow[] = [];
  prisma: CommsOwnerPrisma = {
    commsTemplate: { findFirst: async ({ where, orderBy }) => { const rows = this.templates.filter((t) => t.key === where.key && t.status === where.status).sort((a, b) => (orderBy.version === 'desc' ? b.version - a.version : a.version - b.version)); return rows[0] ?? null; } },
    notificationPreference: { findMany: async ({ where }) => this.prefs.filter((p) => matches(p as never, where)) },
    message: {
      count: async ({ where }) => this.messages.filter((m) => matches(m as never, where)).length,
      findMany: async ({ where, take }) => this.messages.filter((m) => matches(m as never, where)).slice(0, take),
      findUnique: async ({ where }) => this.messages.find((m) => matches(m as never, where)) ?? null,
      updateMany: async ({ where, data }) => { const hit = this.messages.filter((m) => matches(m as never, where)); hit.forEach((m) => Object.assign(m, data)); return { count: hit.length }; },
    },
    deviceToken: {
      findMany: async ({ where, orderBy, take }) => { let rows = this.devices.filter((d) => matches(d as never, where)); if (orderBy?.lastSeenAt === 'desc') rows = rows.sort((a, b) => b.lastSeenAt.getTime() - a.lastSeenAt.getTime()); return take ? rows.slice(0, take) : rows; },
      findFirst: async ({ where }) => { const r = this.devices.find((d) => matches(d as never, where)); return r ? { id: r.id } : null; },
      updateMany: async ({ where, data }) => { const hit = this.devices.filter((d) => matches(d as never, where)); hit.forEach((d) => Object.assign(d, data)); return { count: hit.length }; },
    },
    communicationSuppression: {
      findMany: async ({ where, take }) => this.suppressions.filter((r) => matches(r as never, where)).sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, take),
      findUnique: async ({ where }) => this.suppressions.find((r) => r.id === where.id) ?? null,
      updateMany: async ({ where, data }) => { const hit = this.suppressions.filter((r) => matches(r as never, where)); hit.forEach((r) => Object.assign(r, data)); return { count: hit.length }; },
      upsert: async ({ where, create, update }) => {
        const k = where.market_channel_addressHash;
        let r = this.suppressions.find((x) => x.market === k.market && x.channel === k.channel && x.addressHash === k.addressHash);
        if (r) { Object.assign(r, update); return r; }
        r = { id: `sup_${this.suppressions.length + 1}`, createdAt: new Date(T0), liftedAt: null, ...(create as object) } as SuppressionRow;
        this.suppressions.push(r); return r;
      },
    },
  };
  engagement: CommsOwnerEngagement = {
    inbox: async (sub) => { this.calls.inbox = (this.calls.inbox ?? 0) + 1; return this.messages.filter((m) => m.sub === sub && m.channel === 'INAPP' && m.status === 'SENT').sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime()).slice(0, 100).map((m) => ({ id: m.id, kind: 'BOOKING_CONFIRMED', body: 'text', readAt: m.readAt, createdAt: m.createdAt })); },
    markRead: async (sub, id) => { this.calls.markRead = (this.calls.markRead ?? 0) + 1; this.messages.filter((m) => m.id === id && m.sub === sub).forEach((m) => { m.readAt = new Date(T0); }); },
    setPreference: async (sub, channel, p) => { this.calls.setPreference = (this.calls.setPreference ?? 0) + 1; const r = this.prefs.find((x) => x.sub === sub && x.channel === channel); if (r) Object.assign(r, p); else this.prefs.push({ sub, channel, enabled: true, quietStart: null, quietEnd: null, ...p }); },
    marketingSentSince: async (sub, since) => this.messages.filter((m) => m.sub === sub && m.status === 'SENT' && m.templateId.startsWith('MKT') && m.sentAt && m.sentAt >= since).map((m) => m.sentAt!),
    deliver: async (id) => { this.delivered.push(id); const m = this.messages.find((x) => x.id === id)!; m.status = 'SENT'; return 'SENT'; },
  };
  local = new LocalCommsOwnerPort(this.engagement, new PrismaCommsOwnerStore(this.prisma));
  owner_status(id: string) { return this.messages.find((m) => m.id === id)!.status; }
  msg(o: Partial<Row> & { id: string; sub: string }): Row { const m: Row = { channel: 'PUSH', status: 'SENT', createdAt: ago(H), sentAt: ago(H), dedupeKey: `k:${o.id}`, templateId: 'TPL_A', readAt: null, params: {}, ...o }; this.messages.push(m); return m; }
}

/** The real PortServerController behind a thin node:http adapter (the controller only needs rawBody, headers, status().json()). */
async function serve(owner: CommsOwnerPort) {
  const registry = new PortRegistry(); const store = new MemoryPortStateStore();
  new CommsOwnerPortHandlers(registry, owner).onModuleInit();
  const controller = new PortServerController(registry, store);
  const requests: Array<{ op: string; key?: string }> = []; const drop = new Set<string>();
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (b) => chunks.push(b));
    req.on('end', async () => {
      const m = /^\/api\/v1\/internal\/ports\/([a-z-]+)\/([A-Za-z]+)$/.exec(req.url ?? '');
      if (m) requests.push({ op: m[2]!, key: req.headers['idempotency-key']?.toString() });
      const out = { status: (code: number) => ({ json: (b: unknown) => { if (drop.delete(m?.[2] ?? '')) return void req.socket.destroy(); res.statusCode = code; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)); } }), setHeader: () => undefined };
      await controller.handle(m![1]!, m![2]!, { rawBody: Buffer.concat(chunks), headers: req.headers, body: undefined }, out as never);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, requests, drop, close: () => new Promise<void>((r) => server.close(() => r())) };
}
const ENV_KEYS = ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_COMMS_OWNER_SERVE', 'SEPARATION_PORT_CALLER', 'SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE', 'SEPARATION_PORT_ALLOWED_CALLERS'] as const;
const CTX = { port: 'comms-owner', op: 'x', remote: true } as const;
const code = async (p: Promise<unknown>) => p.then(() => 'OK', (e) => (e instanceof CommsOwnerPortError ? `${e.status} ${e.code}` : `?${(e as Error).message}`));

interface Rig { name: string; port: CommsOwnerPort; owner: Owner; wire?: Awaited<ReturnType<typeof serve>>; close(): Promise<void> }
const direct = async (): Promise<Rig> => { const owner = new Owner(); return { name: 'local (in process)', port: owner.local, owner, close: async () => undefined }; };
const remote = async (): Promise<Rig> => {
  const owner = new Owner();
  process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_COMMS_OWNER_SERVE = 'true'; process.env.SEPARATION_PORT_CALLER = 'marketplace'; process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE = 'true';
  const wire = await serve(owner.local);
  const env = { SEPARATION_PEER_SHARED_URL: wire.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace' };
  const port = new RemoteCommsOwnerPort(new HttpPortTransport({ env, retryBudget: false, random: () => 0, sleep: async () => undefined }));
  return { name: 'remote (real port server)', port, owner, wire, close: wire.close };
};
afterAll(() => { for (const k of ENV_KEYS) delete process.env[k]; });

describe.each([['local', direct], ['remote', remote]] as const)('CommsOwnerPort contract: %s', (_n, make) => {
  let r: Rig;
  beforeEach(async () => { r = await make(); });
  afterEach(async () => { await r.close(); });

  it('getPreferences answers the four channels, row or DEFAULT, and one channel when asked', async () => {
    r.owner.prefs.push({ sub: 's1', channel: 'EMAIL', enabled: false, quietStart: 22, quietEnd: 7 });
    const all = await r.port.getPreferences({ sub: 's1' });
    expect(all.items.map((i) => [i.channel, i.enabled, i.source])).toEqual([['WHATSAPP', true, 'DEFAULT'], ['PUSH', true, 'DEFAULT'], ['SMS', true, 'DEFAULT'], ['EMAIL', false, 'ROW']]);
    expect(all.items[3]).toMatchObject({ quietStart: 22, quietEnd: 7 });
    expect((await r.port.getPreferences({ sub: 's1', channel: 'PUSH' })).items).toHaveLength(1);
  });
  it('another subject never sees a row of s1', async () => {
    r.owner.prefs.push({ sub: 's1', channel: 'PUSH', enabled: false, quietStart: null, quietEnd: null });
    expect((await r.port.getPreferences({ sub: 's2', channel: 'PUSH' })).items[0]).toMatchObject({ enabled: true, source: 'DEFAULT' });
  });
  it('listInApp: INAPP and SENT only, newest first, capped, dates as ISO text, no params or address', async () => {
    for (let i = 0; i < 105; i++) r.owner.msg({ id: `m${i}`, sub: 's1', channel: 'INAPP', createdAt: ago(i * 1000) });
    r.owner.msg({ id: 'push1', sub: 's1', channel: 'PUSH' }); r.owner.msg({ id: 'other', sub: 's2', channel: 'INAPP' }); r.owner.msg({ id: 'failed', sub: 's1', channel: 'INAPP', status: 'FAILED' });
    const a = await r.port.listInApp({ sub: 's1' });
    expect(a.items).toHaveLength(100); expect(a.items[0]!.id).toBe('m0');
    expect(typeof a.items[0]!.createdAt).toBe('string');
    expect(JSON.stringify(a)).not.toMatch(/push1|other|failed|phone|email|address/i);
    expect((await r.port.listInApp({ sub: 's1', limit: 5 })).items).toHaveLength(5);
  });
  it('countRecent equals the old patient-notice query for the 3 windows, the INAPP exclusion and the status set', async () => {
    const ids = ['TPL_A', 'TPL_B'];
    r.owner.msg({ id: 'a', sub: 's1', channel: 'PUSH', status: 'SENT', createdAt: ago(5 * 60_000) });
    r.owner.msg({ id: 'b', sub: 's1', channel: 'EMAIL', status: 'SCHEDULED', createdAt: ago(5 * H), templateId: 'TPL_B' });
    r.owner.msg({ id: 'c', sub: 's1', channel: 'PUSH', status: 'SENT', createdAt: ago(3 * 24 * H) });
    r.owner.msg({ id: 'd', sub: 's1', channel: 'INAPP', status: 'SENT', createdAt: ago(5 * 60_000) });
    r.owner.msg({ id: 'e', sub: 's1', channel: 'PUSH', status: 'FAILED', createdAt: ago(5 * 60_000) });
    r.owner.msg({ id: 'f', sub: 's1', channel: 'PUSH', status: 'SENT', createdAt: ago(5 * 60_000), templateId: 'OTHER' });
    r.owner.msg({ id: 'g', sub: 's2', channel: 'PUSH', status: 'SENT', createdAt: ago(5 * 60_000) });
    const reference = (windowMs: number) => r.owner.messages.filter((m) => m.sub === 's1' && m.channel !== 'INAPP' && ids.includes(m.templateId) && ['SENT', 'SCHEDULED'].includes(m.status) && m.createdAt.getTime() >= Date.now() - windowMs).length;
    const q = { sub: 's1', windowsMs: [24 * H, 7 * 24 * H, 10 * 60_000], templateIds: ids, excludeChannel: 'INAPP' as const, statuses: ['SENT', 'SCHEDULED'] as Array<'SENT' | 'SCHEDULED'> };
    const a = await r.port.countRecent(q);
    expect(a.counts).toEqual(q.windowsMs.map(reference));
    expect(a.counts).toEqual([2, 3, 1]);
  });
  it('marketingSentSince answers ISO times of the subject only', async () => {
    r.owner.msg({ id: 'k1', sub: 's1', templateId: 'MKT_1', sentAt: ago(2 * H) }); r.owner.msg({ id: 'k2', sub: 's2', templateId: 'MKT_1', sentAt: ago(2 * H) }); r.owner.msg({ id: 'k3', sub: 's1', templateId: 'TPL_A', sentAt: ago(2 * H) });
    expect((await r.port.marketingSentSince({ sub: 's1', since: ago(24 * H).toISOString() })).sentAt).toHaveLength(1);
  });
  it('messageStatus: by id and sub, by dedupeKey, by allow-listed prefix; another subject reads like a missing one; only 3 param keys leave', async () => {
    r.owner.msg({ id: 'n1', sub: 's1', dedupeKey: 'pn:K:s1:e1:INAPP', params: { kind: 'K', ref: 'r1', refType: 'RESULT', secret: 'x', email: 'a@b.c' } });
    r.owner.msg({ id: 'x1', sub: 's1', dedupeKey: 'LAB_RESULT_RELEASED:rec1:1:A', status: 'FAILED' }); r.owner.msg({ id: 'x2', sub: 's2', dedupeKey: 'LAB_RESULT_RELEASED:rec1:1:B' });
    const a = await r.port.messageStatus({ sub: 's1', id: 'n1' });
    expect(a.items[0]).toMatchObject({ id: 'n1', status: 'SENT', noticeParams: { kind: 'K', ref: 'r1', refType: 'RESULT' } });
    expect(JSON.stringify(a)).not.toMatch(/secret|a@b\.c/);
    expect((await r.port.messageStatus({ sub: 's2', id: 'n1' })).items).toEqual([]);
    expect((await r.port.messageStatus({ sub: 's1', dedupeKey: 'pn:K:s1:e1:INAPP' })).items).toHaveLength(1);
    expect((await r.port.messageStatus({ sub: 's1', dedupeKeyPrefix: 'LAB_RESULT_RELEASED:rec1:1:' })).items.map((i) => i.id)).toEqual(['x1']);
  });
  it('messageStatus carries templateId (patient-notice.resolve keeps its TEMPLATE_IDS check on the owner view)', async () => {
    // W1 slice 3 (P12-02-2): patient-notice.resolve must reject a message whose template is not in its notice set. The port view already
    // carries the allow-listed noticeParams; templateId is the identifier the caller checks (never a body or an address).
    r.owner.msg({ id: 'n1', sub: 's1', templateId: 'TPL_NOTICE', dedupeKey: 'pn:K:s1:e1:INAPP', params: { kind: 'K', ref: 'r1', refType: 'RESULT' } });
    expect((await r.port.messageStatus({ sub: 's1', id: 'n1' })).items[0]).toMatchObject({ id: 'n1', templateId: 'TPL_NOTICE' });
    expect((await r.port.messageStatus({ sub: 's1', dedupeKey: 'pn:K:s1:e1:INAPP' })).items[0]).toMatchObject({ templateId: 'TPL_NOTICE' });
    expect((await r.port.messageStatus({ sub: 's2', id: 'n1' })).items).toEqual([]);
  });
  it('activeTemplate: the ACTIVE newest row for one key as its source texts only; other statuses, keys and older versions never win; no row -> null', async () => {
    r.owner.templates.push(
      { key: 'kiorly.otp', version: 1, status: 'ACTIVE', subjectEn: 'old subject', subjectAr: 'قديم', textEn: 'old body', textAr: 'قديم' },
      { key: 'kiorly.otp', version: 3, status: 'ACTIVE', subjectEn: 'DB subject', subjectAr: 'موضوع', textEn: 'DB body {code}', textAr: 'نص {code}', secret: 'must-not-leave' } as never,
      { key: 'kiorly.otp', version: 9, status: 'RETIRED', subjectEn: 'retired', subjectAr: 'م', textEn: 'retired body', textAr: 'م' },
      { key: 'kiorly.other', version: 5, status: 'ACTIVE', subjectEn: null, subjectAr: null, textEn: 'other', textAr: 'آخر' },
    );
    const a = await r.port.activeTemplate({ key: 'kiorly.otp' });
    expect(a.template).toEqual({ key: 'kiorly.otp', version: 3, subjectEn: 'DB subject', subjectAr: 'موضوع', textEn: 'DB body {code}', textAr: 'نص {code}' });
    expect(JSON.stringify(a)).not.toContain('must-not-leave'); // only the six source fields leave the owner
    expect(typeof a.asOf).toBe('string');
    expect((await r.port.activeTemplate({ key: 'kiorly.missing' })).template).toBeNull();
    expect((await r.port.activeTemplate({ key: 'kiorly.other' })).template).toMatchObject({ version: 5, subjectEn: null, subjectAr: null });
  });
  it('IR 1300Z: activeTemplate accepts the generic seed key *.<name> (in-code COMMS_TEMPLATE sources) and still refuses malformed keys', async () => {
    r.owner.templates.push({ key: '*.otp', version: 2, status: 'ACTIVE', subjectEn: 'generic subject', subjectAr: 'عام', textEn: 'generic body', textAr: 'نص', secret: 'must-not-leave' } as never);
    const g = await r.port.activeTemplate({ key: '*.otp' });
    expect(g.template).toMatchObject({ key: '*.otp', version: 2, subjectEn: 'generic subject', textEn: 'generic body' });
    expect(JSON.stringify(g)).not.toContain('must-not-leave');
    expect((await r.port.activeTemplate({ key: '*.missing' })).template).toBeNull();
    for (const bad of ['*', '*.', '*..otp', '.otp', 'bad key', '*otp', '', '*.*', 'a'.repeat(121)])
      await expect(r.port.activeTemplate({ key: bad })).rejects.toMatchObject({ status: 400 });
  });
  it('W1 slice 2: listSuppressions is bounded, newest first, active-only by default; the view never carries the address or the full hash', async () => {
    const hashA = 'A'.repeat(43);
    r.owner.suppressions.push(
      { id: 'sup1', market: 'EG', channel: 'WHATSAPP', reason: 'STOP', source: 'whatsapp-inbound', addressHash: hashA, createdAt: ago(2 * H), liftedAt: null },
      { id: 'sup2', market: 'EG', channel: 'EMAIL', reason: 'MANUAL', source: 'ops:u1', addressHash: 'B'.repeat(43), createdAt: ago(H), liftedAt: ago(30 * 60_000) },
      { id: 'sup3', market: 'SA', channel: 'ALL', reason: 'COMPLAINT', source: 'system', addressHash: 'C'.repeat(43), createdAt: ago(5 * H), liftedAt: null },
    );
    const active = await r.port.listSuppressions({});
    expect(active.items.map((i) => i.id)).toEqual(['sup1', 'sup3']);
    expect(active.items[0]).toMatchObject({ id: 'sup1', market: 'EG', channel: 'WHATSAPP', reason: 'STOP', source: 'whatsapp-inbound', liftedAt: null, hashTail: hashA.slice(-6) });
    expect(JSON.stringify(active)).not.toContain(hashA);
    const all = await r.port.listSuppressions({ includeLifted: true });
    expect(all.items.map((i) => i.id)).toEqual(['sup2', 'sup1', 'sup3']);
    expect(all.items[0]).toMatchObject({ id: 'sup2', liftedAt: ago(30 * 60_000).toISOString() });
    expect((await r.port.listSuppressions({ take: 1 })).items.map((i) => i.id)).toEqual(['sup1']);
  });
  it('W1 slice 2: suppressionStatus answers id/liftedAt or null; addSuppression upserts by (market, channel, hash) and a repeat resets a lifted row; liftSuppression is a CAS', async () => {
    const hash = 'D'.repeat(43);
    const add = { market: 'EG', channel: 'WHATSAPP' as const, reason: 'STOP' as const, source: 'whatsapp-inbound', addressHash: hash, idempotencyKey: 'supp-key-0001', issuedAt: NOW() };
    const created = await r.port.addSuppression(add);
    expect(created.suppression).toMatchObject({ market: 'EG', channel: 'WHATSAPP', reason: 'STOP', source: 'whatsapp-inbound', liftedAt: null, hashTail: hash.slice(-6) });
    expect(JSON.stringify(created)).not.toContain(hash);
    const id = created.suppression.id;
    expect(await r.port.suppressionStatus({ id })).toMatchObject({ suppression: { id, liftedAt: null } });
    expect(await r.port.suppressionStatus({ id: 'missing' })).toMatchObject({ suppression: null });
    expect((await r.port.liftSuppression({ id, idempotencyKey: 'lift-key-0001', issuedAt: NOW() })).lifted).toBe(true);
    expect((await r.port.liftSuppression({ id, idempotencyKey: 'lift-key-0002', issuedAt: NOW() })).lifted).toBe(false);
    expect((await r.port.suppressionStatus({ id })).suppression?.liftedAt).toEqual(expect.any(String));
    const again = await r.port.addSuppression({ ...add, reason: 'MANUAL', source: 'ops:u1', idempotencyKey: 'supp-key-0002' });
    expect(again.suppression.id).toBe(id);
    expect(again.suppression).toMatchObject({ reason: 'MANUAL', source: 'ops:u1', liftedAt: null });
    expect(r.owner.suppressions).toHaveLength(1);
  });
  it('setPreference: PATIENT turns on and off; the row view comes back; a quiet-hours change alone is allowed', async () => {
    const k = (n: string) => commsOwnerKey.setPreference('s1', 'EMAIL', n);
    expect(await r.port.setPreference({ sub: 's1', channel: 'EMAIL', enabled: false, source: 'PATIENT', idempotencyKey: k('aaaaaaaa'), issuedAt: NOW() })).toMatchObject({ enabled: false, source: 'ROW' });
    expect((await r.port.setPreference({ sub: 's1', channel: 'EMAIL', enabled: true, source: 'PATIENT', idempotencyKey: k('bbbbbbbb'), issuedAt: NOW() })).enabled).toBe(true);
    expect(await r.port.setPreference({ sub: 's1', channel: 'EMAIL', quietStart: 21, quietEnd: 6, source: 'SYSTEM', idempotencyKey: k('cccccccc'), issuedAt: NOW() })).toMatchObject({ quietStart: 21, quietEnd: 6 });
  });
  it('consent ratchet: STOP_KEYWORD and SYSTEM can disable but never enable; nothing changes on refusal', async () => {
    await r.port.setPreference({ sub: 's1', channel: 'WHATSAPP', enabled: false, source: 'STOP_KEYWORD', idempotencyKey: 'stop-aaaaaaaa', issuedAt: NOW() });
    for (const source of ['SYSTEM', 'STOP_KEYWORD'] as const) expect(await code(r.port.setPreference({ sub: 's1', channel: 'WHATSAPP', enabled: true, source, idempotencyKey: `lift-${source}-1`, issuedAt: NOW() }))).toBe('403 COMMS_OWNER_RATCHET');
    expect(r.owner.prefs.find((p) => p.sub === 's1' && p.channel === 'WHATSAPP')!.enabled).toBe(false);
  });
  it('idempotency: the same key replays (one effect); ON, OFF, ON with three keys ends ON; the same key with another body is refused', async () => {
    const at = NOW(); // a retry is the SAME command (same key, same body, same issuedAt)
    const c = (enabled: boolean, key: string) => ({ sub: 's1', channel: 'PUSH' as const, enabled, source: 'PATIENT' as const, idempotencyKey: key, issuedAt: at });
    await r.port.setPreference(c(false, 'pref-key-0001')); await r.port.setPreference(c(false, 'pref-key-0001'));
    if (r.wire) expect(r.owner.calls.setPreference).toBe(1); // the port server stores the answer per key; LOCAL is a natural upsert and converges
    await r.port.setPreference(c(true, 'pref-key-0002')); await r.port.setPreference(c(false, 'pref-key-0003')); await r.port.setPreference(c(true, 'pref-key-0004'));
    expect(r.owner.prefs.find((p) => p.channel === 'PUSH')!.enabled).toBe(true);
    if (r.wire) expect(await code(r.port.setPreference(c(true, 'pref-key-0001')))).toBe('409 IDEMPOTENCY_KEY_REUSED');
  });
  it('markRead sets readAt for the owner of the message only', async () => {
    r.owner.msg({ id: 'n1', sub: 's1', channel: 'INAPP' });
    await r.port.markRead({ sub: 's2', id: 'n1', idempotencyKey: 'read-key-0001', issuedAt: NOW() });
    expect(r.owner.messages[0]!.readAt).toBeNull();
    await r.port.markRead({ sub: 's1', id: 'n1', idempotencyKey: 'read-key-0002', issuedAt: NOW() });
    expect(r.owner.messages[0]!.readAt).not.toBeNull();
  });
  it('requeueFailed: FAILED to SCHEDULED then delivered, only under the allow-listed prefix, and a replay does not requeue twice', async () => {
    r.owner.msg({ id: 'f1', sub: 's1', dedupeKey: 'LAB_RESULT_RELEASED:rec1:2:EMAIL', status: 'FAILED' });
    r.owner.msg({ id: 'f2', sub: 's1', dedupeKey: 'LAB_RESULT_RELEASED:rec1:2:PUSH', status: 'SENT' });
    r.owner.msg({ id: 'f3', sub: 's1', dedupeKey: 'OTHER:rec1:2:PUSH', status: 'FAILED' });
    const c = { sub: 's1', dedupeKeyPrefix: 'LAB_RESULT_RELEASED:rec1:2:', idempotencyKey: 'requeue-key-0001', issuedAt: NOW() };
    expect(await r.port.requeueFailed(c)).toEqual({ retried: 1, delivered: 1 });
    if (r.wire) expect(await r.port.requeueFailed(c)).toEqual({ retried: 1, delivered: 1 }); // same key: the stored answer (LOCAL has no key store; its compare-and-set requeues nothing the second time)
    else expect(await r.port.requeueFailed(c)).toEqual({ retried: 0, delivered: 0 });
    expect(r.owner.delivered).toEqual(['f1']);
    expect(r.owner.messages.find((m) => m.id === 'f3')!.status).toBe('FAILED');
  });
  it('input bounds are refused with 400 before any state is touched', async () => {
    const bad = [
      r.port.getPreferences({ sub: '' }), r.port.getPreferences({ sub: 's1', channel: 'INAPP' as never }), r.port.listInApp({ sub: 's1', limit: 101 }),
      r.port.activeTemplate({ key: '' }), r.port.activeTemplate({ key: 'has space' }), r.port.activeTemplate({ key: 'x'.repeat(121) }), r.port.activeTemplate({} as never),
      r.port.countRecent({ sub: 's1', windowsMs: [], templateIds: ['a'], statuses: ['SENT'] }), r.port.countRecent({ sub: 's1', windowsMs: [1, 2, 3, 4, 5], templateIds: ['a'], statuses: ['SENT'] }),
      r.port.countRecent({ sub: 's1', windowsMs: [32 * 86_400_000], templateIds: ['a'], statuses: ['SENT'] }), r.port.countRecent({ sub: 's1', windowsMs: [1], templateIds: Array.from({ length: 51 }, (_, i) => `t${i}`), statuses: ['SENT'] }),
      r.port.messageStatus({ sub: 's1', dedupeKeyPrefix: 'ANY:' }), r.port.messageStatus({ sub: 's1', id: 'a', dedupeKey: 'b' } as never), r.port.messageStatus({ id: 'a' } as never), r.port.messageStatus({ dedupeKey: 'pn:K:s1:e1:INAPP' } as never), r.port.messageStatus({ dedupeKeyPrefix: 'LAB_RESULT_RELEASED:rec1:1:' } as never),
      r.port.messageStatus({ sub: 's1', dedupeKeyPrefix: 'LAB_RESULT_RELEASED:', limit: 100_000 }), r.port.marketingSentSince({ sub: 's1', since: '1970-01-01T00:00:00Z' }), r.port.marketingSentSince({ sub: 's1', since: new Date(Date.now() + 3600_000).toISOString() }),
      r.port.requeueFailed({ sub: 's1', dedupeKeyPrefix: '', idempotencyKey: 'requeue-key-0002', issuedAt: NOW() }), r.port.requeueFailed({ sub: 's1', dedupeKeyPrefix: 'LAB_RESULT_RELEASED:', idempotencyKey: 'short', issuedAt: NOW() }), r.port.requeueFailed({ dedupeKeyPrefix: 'LAB_RESULT_RELEASED:', idempotencyKey: 'requeue-key-0003', issuedAt: NOW() } as never),
      r.port.setPreference({ sub: 's1', channel: 'PUSH', source: 'PATIENT', idempotencyKey: 'pref-key-9999', issuedAt: NOW() }), r.port.setPreference({ sub: 's1', channel: 'PUSH', enabled: false, quietStart: 25, source: 'PATIENT', idempotencyKey: 'pref-key-9998', issuedAt: NOW() }),
      r.port.setPreference({ sub: 's1', channel: 'PUSH', enabled: false, source: 'ADMIN' as never, idempotencyKey: 'pref-key-9997', issuedAt: NOW() }),
      r.port.listSuppressions({ take: 201 }), r.port.listSuppressions({ includeLifted: 'yes' as never }), r.port.suppressionStatus({ id: 'bad id' }),
      r.port.addSuppression({ market: 'EG', channel: 'SMS', reason: 'MANUAL', source: 'ops:u1', addressHash: 'short', idempotencyKey: 'supp-key-9001', issuedAt: NOW() }),
      r.port.addSuppression({ market: 'EG', channel: 'FAX' as never, reason: 'MANUAL', source: 'ops:u1', addressHash: 'A'.repeat(43), idempotencyKey: 'supp-key-9002', issuedAt: NOW() }),
      r.port.addSuppression({ market: 'EG', channel: 'SMS', reason: 'NOPE' as never, source: 'ops:u1', addressHash: 'A'.repeat(43), idempotencyKey: 'supp-key-9003', issuedAt: NOW() }),
      r.port.liftSuppression({ id: 'bad id', idempotencyKey: 'lift-key-9001', issuedAt: NOW() }),
    ];
    for (const p of bad) expect(await code(p)).toBe('400 COMMS_OWNER_BAD_INPUT');
    expect(r.owner.calls.setPreference ?? 0).toBe(0);
  });
});

describe('REMOTE fail closed', () => {
  const dead = (url: string, extra?: Partial<ConstructorParameters<typeof HttpPortTransport>[0]>) => new RemoteCommsOwnerPort(new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace' }, retryBudget: false, random: () => 0, sleep: async () => undefined, ...extra } as never));
  const everyOp = (p: CommsOwnerPort) => ({
    getPreferences: () => p.getPreferences({ sub: 's1' }), listInApp: () => p.listInApp({ sub: 's1' }),
    countRecent: () => p.countRecent({ sub: 's1', windowsMs: [1000], templateIds: ['t'], statuses: ['SENT'] }), marketingSentSince: () => p.marketingSentSince({ sub: 's1', since: new Date().toISOString() }),
    messageStatus: () => p.messageStatus({ sub: 's1', id: 'm1' }), activeTemplate: () => p.activeTemplate({ key: 'kiorly.otp' }), setPreference: () => p.setPreference({ sub: 's1', channel: 'PUSH', enabled: false, source: 'PATIENT', idempotencyKey: 'pref-key-0001', issuedAt: NOW() }),
    markRead: () => p.markRead({ sub: 's1', id: 'm1', idempotencyKey: 'read-key-0001', issuedAt: NOW() }), requeueFailed: () => p.requeueFailed({ sub: 's1', dedupeKeyPrefix: COMMS_REQUEUE_PREFIXES[0]!, idempotencyKey: 'requeue-key-0001', issuedAt: NOW() }),
    listSuppressions: () => p.listSuppressions({}), suppressionStatus: () => p.suppressionStatus({ id: 'sup1' }),
    addSuppression: () => p.addSuppression({ market: 'EG', channel: 'SMS', reason: 'MANUAL', source: 'ops:u1', addressHash: 'A'.repeat(43), idempotencyKey: 'supp-key-0001', issuedAt: NOW() }),
    liftSuppression: () => p.liftSuppression({ id: 'sup1', idempotencyKey: 'lift-key-0001', issuedAt: NOW() }),
    activeDevices: () => p.activeDevices({ sub: 's1' }), listDevices: () => p.listDevices({ sub: 's1' }), devicesByIds: () => p.devicesByIds({ sub: 's1', ids: ['kx_dev_1'] }),
    deviceById: () => p.deviceById({ id: 'kx_dev_1', sub: 's1' }), revokeDevice: () => p.revokeDevice({ id: 'kx_dev_1', sub: 's1', idempotencyKey: 'devrev-key-0001', issuedAt: NOW() }),
  });
  it('the operations table of the port equals PORT_DEFS (every op exists once, mutating flags agree)', () => {
    const def = PORT_DEFS[COMMS_OWNER_PORT_NAME]; expect(def.callee).toBe('SHARED');
    expect(Object.keys(def.ops).sort()).toEqual(Object.keys(COMMS_OWNER_OPS).sort());
    for (const [op, mutating] of Object.entries(COMMS_OWNER_OPS)) expect(def.ops[op]!.mutating).toBe(mutating);
  });
  it('an unreachable owner is a typed 503 for every op, never an answer', async () => {
    const port = dead('http://127.0.0.1:1');
    for (const [op, call] of Object.entries(everyOp(port))) expect([op, await code(call())]).toEqual([op, '503 COMMS_OWNER_UNAVAILABLE']);
  });
  it('an unconfigured peer is a typed 503 for every op', async () => {
    const port = new RemoteCommsOwnerPort(new HttpPortTransport({ env: {}, retryBudget: false } as never));
    for (const [op, call] of Object.entries(everyOp(port))) expect([op, await code(call())]).toEqual([op, '503 COMMS_OWNER_UNAVAILABLE']);
  });
  it('a 5xx and a stalled owner are 503 with the same key retryable', async () => {
    const owner = new Owner(); process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_COMMS_OWNER_SERVE = 'true';
    const boom: CommsOwnerPort = { ...owner.local, mode: 'LOCAL', getPreferences: async () => { throw new Error('db down'); } } as never;
    const w = await serve(boom);
    try {
      const e = await dead(w.url).getPreferences({ sub: 's1' }).catch((x) => x as CommsOwnerPortError);
      expect(e).toBeInstanceOf(CommsOwnerPortError); expect(e).toMatchObject({ status: 503, code: 'COMMS_OWNER_UNAVAILABLE', retrySameKey: true });
    } finally { await w.close(); }
  });
  it('the caller helpers turn any failure into "not enabled, not known" and "cap unknown", never a default', async () => {
    const down = dead('http://127.0.0.1:1');
    expect(await readPreferenceFailClosed(down, { sub: 's1', channel: 'PUSH' })).toEqual({ enabled: false, known: false, quietStart: null, quietEnd: null });
    expect(await readPreferenceFailClosed({ getPreferences: async () => { throw 'x'; } }, { sub: 's1', channel: 'PUSH' })).toMatchObject({ enabled: false, known: false });
    expect(await readPreferenceFailClosed({ getPreferences: async () => ({ items: [], asOf: '' }) }, { sub: 's1', channel: 'PUSH' })).toMatchObject({ enabled: false, known: false });
    expect(await readPreferenceFailClosed({ getPreferences: async () => ({ items: [{ channel: 'PUSH', enabled: true, quietStart: null, quietEnd: null, source: 'DEFAULT' }], asOf: '' }) }, { sub: 's1', channel: 'PUSH' })).toMatchObject({ enabled: true, known: true });
    expect(await countRecentFailClosed(down, { sub: 's1', windowsMs: [1000], templateIds: ['t'], statuses: ['SENT'] })).toBeNull();
    expect(await countRecentFailClosed({ countRecent: async () => ({ counts: [1, 2], asOf: '' }) }, { sub: 's1', windowsMs: [1000], templateIds: ['t'], statuses: ['SENT'] })).toBeNull(); // length mismatch is malformed
    expect(await countRecentFailClosed({ countRecent: async () => ({ counts: [0], asOf: '' }) }, { sub: 's1', windowsMs: [1000], templateIds: ['t'], statuses: ['SENT'] })).toEqual([0]);
  });
  it('commsOwnerHttpError keeps a definitive 4xx and maps anything else to 503', () => {
    expect(commsOwnerHttpError(new Error('x'))).toMatchObject({ status: 503, code: 'COMMS_OWNER_UNAVAILABLE', retrySameKey: true });
    expect(commsOwnerHttpError(new CommsOwnerPortError(403, 'COMMS_OWNER_RATCHET'))).toMatchObject({ status: 403 });
  });
  it('a lost answer after commit: the transport retries with the SAME key and the owner replays, one effect', async () => {
    const owner = new Owner(); process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_COMMS_OWNER_SERVE = 'true';
    const w = await serve(owner.local);
    try {
      const port = dead(w.url); w.drop.add('setPreference');
      const c = { sub: 's1', channel: 'SMS' as const, enabled: false, source: 'PATIENT' as const, idempotencyKey: 'pref-key-lost1', issuedAt: NOW() };
      expect((await port.setPreference(c)).enabled).toBe(false);
      expect(owner.calls.setPreference).toBe(1);
      expect(w.requests.filter((x) => x.op === 'setPreference').map((x) => x.key)).toEqual(['pref-key-lost1', 'pref-key-lost1']);
    } finally { await w.close(); }
  });
});

describe('caller allow-list and handler guards', () => {
  it('a caller outside SEPARATION_PORT_ALLOWED_CALLERS is refused (403), the owner is not reached', async () => {
    const owner = new Owner(); process.env.SEPARATION_PORT_SECRET = SECRET; process.env.SEPARATION_PORT_COMMS_OWNER_SERVE = 'true'; process.env.SEPARATION_PORT_ALLOWED_CALLERS = 'provider';
    const w = await serve(owner.local);
    try {
      const port = new RemoteCommsOwnerPort(new HttpPortTransport({ env: { SEPARATION_PEER_SHARED_URL: w.url, SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace' }, retryBudget: false, random: () => 0, sleep: async () => undefined } as never));
      expect(await code(port.listInApp({ sub: 's1' }))).toMatch(/^(403|503) /);
      expect(owner.calls.inbox ?? 0).toBe(0);
    } finally { delete process.env.SEPARATION_PORT_ALLOWED_CALLERS; await w.close(); }
  });
  it('a service that is not the owner never serves the port (503 COMMS_OWNER_NOT_LOCAL)', async () => {
    const h = new CommsOwnerPortHandlers(new PortRegistry(), new RemoteCommsOwnerPort(new HttpPortTransport({ env: {} } as never)));
    await expect(h.handler('getPreferences')({ sub: 's1' }, CTX)).rejects.toMatchObject({ status: 503, code: 'COMMS_OWNER_NOT_LOCAL' });
  });
  it('the handler refuses a header key that differs from the command key and reads only the known fields', async () => {
    const owner = new Owner(); const h = new CommsOwnerPortHandlers(new PortRegistry(), owner.local);
    await expect(h.handler('markRead')({ sub: 's1', id: 'm1', idempotencyKey: 'read-key-0001', issuedAt: NOW() }, { port: 'comms-owner', op: 'markRead', idempotencyKey: 'read-key-9999', remote: true })).rejects.toMatchObject({ status: 400 });
    owner.msg({ id: 'm1', sub: 's1', channel: 'INAPP' });
    const out = await h.handler('listInApp')({ sub: 's1', drop: 'table', where: { any: 1 } } as never, CTX) as { items: unknown[] };
    expect(out.items).toHaveLength(1);
  });
});

describe('contract rules', () => {
  it('every state-changing op demands a key of 8 to 120 safe characters; reads do not', () => {
    for (const [op, mutating] of Object.entries(COMMS_OWNER_OPS)) {
      const base = ({ getPreferences: { sub: 's' }, listInApp: { sub: 's' }, countRecent: { sub: 's', windowsMs: [1], templateIds: ['t'], statuses: ['SENT'] }, marketingSentSince: { sub: 's', since: new Date().toISOString() }, messageStatus: { sub: 's', id: 'i' }, activeTemplate: { key: 'kiorly.otp' }, listSuppressions: {}, suppressionStatus: { id: 'i' }, activeDevices: { sub: 's' }, listDevices: { sub: 's' }, devicesByIds: { sub: 's', ids: ['d'] }, deviceById: { id: 'd', sub: 's' }, revokeDevice: { id: 'd', sub: 's' }, addSuppression: { market: 'EG', channel: 'SMS', reason: 'MANUAL', source: 'ops:u1', addressHash: 'A'.repeat(43), issuedAt: NOW() }, liftSuppression: { id: 'i', issuedAt: NOW() }, setPreference: { sub: 's', channel: 'PUSH', enabled: false, source: 'PATIENT', issuedAt: NOW() }, markRead: { sub: 's', id: 'i', issuedAt: NOW() }, requeueFailed: { sub: 's', dedupeKeyPrefix: COMMS_REQUEUE_PREFIXES[0], issuedAt: NOW() } } as Record<string, object>)[op]!;
      if (mutating) { expect(() => assertCommsOwnerCall(op as never, base)).toThrow(/idempotencyKey/); expect(() => assertCommsOwnerCall(op as never, { ...base, idempotencyKey: 'a b c d e f g h' })).toThrow(/idempotencyKey/); expect(() => assertCommsOwnerCall(op as never, { ...base, idempotencyKey: 'abcdefgh', issuedAt: NOW() })).not.toThrow(); }
      else expect(() => assertCommsOwnerCall(op as never, base)).not.toThrow();
    }
  });
  it('keys keep the nonce inside 120 characters and differ per logical call', () => {
    const long = 's'.repeat(200);
    expect(commsOwnerKey.setPreference(long, 'EMAIL', 'nonce-1').length).toBeLessThanOrEqual(120);
    expect(commsOwnerKey.setPreference(long, 'EMAIL', 'nonce-1')).toContain('nonce-1');
    expect(commsOwnerKey.setPreference('s1', 'EMAIL', 'n1')).not.toBe(commsOwnerKey.setPreference('s1', 'EMAIL', 'n2'));
    expect(commsOwnerKey.requeueFailed('s1', 'LAB_RESULT_RELEASED:', 'n1')).not.toBe(commsOwnerKey.requeueFailed('s2', 'LAB_RESULT_RELEASED:', 'n1'));
    expect(commsOwnerKey.addSuppression(long, 'SMS', 'nonce-1').length).toBeLessThanOrEqual(120); expect(commsOwnerKey.addSuppression('EG', 'SMS', 'n1')).not.toBe(commsOwnerKey.addSuppression('EG', 'SMS', 'n2'));
    expect(commsOwnerKey.liftSuppression(long, 'nonce-1').length).toBeLessThanOrEqual(120); expect(commsOwnerKey.liftSuppression('s1', 'n1')).not.toBe(commsOwnerKey.liftSuppression('s1', 'n2'));
    expect(commsOwnerKey.revokeDevice('nonce-1')).toBe('comms-devrev:nonce-1'); expect(commsOwnerKey.revokeDevice('n1')).not.toBe(commsOwnerKey.revokeDevice('n2'));
  });
  it('commsOwnerPortMode: unset and false are LOCAL, true is REMOTE, anything else is a boot error', () => {
    expect(commsOwnerPortMode({})).toBe('LOCAL'); expect(commsOwnerPortMode({ COMMS_OWNER_PORT_REMOTE: 'false' })).toBe('LOCAL'); expect(commsOwnerPortMode({ COMMS_OWNER_PORT_REMOTE: 'TRUE' })).toBe('REMOTE');
    expect(() => commsOwnerPortMode({ COMMS_OWNER_PORT_REMOTE: 'yes' })).toThrow(/must be true or false/);
  });
  it('REMOTE without the owner URL or a 32+ character secret refuses to boot (names only); LOCAL needs its owner factory', () => {
    expect(() => assertCommsOwnerPortConfig({ COMMS_OWNER_PORT_REMOTE: 'true' })).toThrow(/SEPARATION_PEER_SHARED_URL.*SEPARATION_PORT_SECRET/);
    expect(() => assertCommsOwnerPortConfig({ COMMS_OWNER_PORT_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://x', SEPARATION_PORT_SECRET: 'short' })).toThrow(/SEPARATION_PORT_SECRET/);
    expect(() => CommsOwnerPortModule.register({ env: { COMMS_OWNER_PORT_REMOTE: 'true' } })).toThrow(/not configured/);
    expect(() => CommsOwnerPortModule.register({ env: {} })).toThrow(/needs `local`/);
    const m = CommsOwnerPortModule.register({ env: { COMMS_OWNER_PORT_REMOTE: 'true', SEPARATION_PEER_SHARED_URL: 'http://x', SEPARATION_PORT_SECRET: SECRET } });
    expect(m.providers).toHaveLength(1);
    const local = CommsOwnerPortModule.register({ env: {}, local: { useFactory: () => ({ engagement: new Owner().engagement, store: new PrismaCommsOwnerStore(new Owner().prisma) }) } });
    expect(local.imports).toEqual([]); // not served: no port server, no routes
  });
  it('SERVE on without a PortRegistry refuses to start (the W552 lesson)', () => {
    process.env.SEPARATION_PORT_COMMS_OWNER_SERVE = 'true';
    try { expect(() => new CommsOwnerPortHandlers(undefined, new Owner().local).onModuleInit()).toThrow(/no PortRegistry/); } finally { delete process.env.SEPARATION_PORT_COMMS_OWNER_SERVE; }
    expect(() => new CommsOwnerPortHandlers(undefined, new Owner().local).onModuleInit()).not.toThrow();
  });
  it('the fake where-evaluator rejects a query shape the store does not use (a new shape cannot slip in untested)', async () => {
    const o = new Owner(); o.msg({ id: 'a', sub: 's' });
    await expect(o.prisma.message.count({ where: { sub: { lt: 1 } } })).rejects.toThrow(/unsupported/);
  });
});

describe('W836 findings batch (F1 to F4, M1, M2)', () => {
  const k = (n: string) => `w836-key-${n}`;
  it('F1: messageStatus needs sub in every form and another subject reads like a missing one (id, dedupeKey, prefix)', async () => {
    const o = new Owner();
    o.msg({ id: 'a1', sub: 's1', dedupeKey: 'LAB_RESULT_RELEASED:r:1:A' }); o.msg({ id: 'b1', sub: 's2', dedupeKey: 'LAB_RESULT_RELEASED:r:1:B' });
    expect((await o.local.messageStatus({ sub: 's1', dedupeKeyPrefix: 'LAB_RESULT_RELEASED:r:1:' })).items.map((i) => i.id)).toEqual(['a1']);
    expect((await o.local.messageStatus({ sub: 's1', dedupeKey: 'LAB_RESULT_RELEASED:r:1:B' })).items).toEqual([]);
    expect((await o.local.messageStatus({ sub: 's1', id: 'b1' })).items).toEqual([]);
    for (const q of [{ dedupeKey: 'LAB_RESULT_RELEASED:r:1:A' }, { dedupeKeyPrefix: 'LAB_RESULT_RELEASED:r:1:' }, { id: 'a1' }]) await expect(o.local.messageStatus(q as never)).rejects.toMatchObject({ status: 400 });
  });
  it('F1 (mutant B of W789): the LOCAL port drops a row of another subject or without a subject even when the store returns one', async () => {
    const o = new Owner(); const mk = (id: string, sub?: string): MessageRow => ({ id, sub, status: 'SENT', channel: 'PUSH', templateId: 'TPL_X', createdAt: new Date(), sentAt: null });
    const port = new LocalCommsOwnerPort(o.engagement, { preferences: async () => [], count: async () => 0, messages: async () => [mk('x', 's2'), mk('y'), mk('z', 's1')], requeueFailed: async () => [], templateSource: async () => null, listSuppressions: async () => [], suppressionStatus: async () => null, addSuppression: async () => { throw new Error('unused'); }, liftSuppression: async () => false, activeDevices: async () => [], devicesByIds: async () => [], deviceById: async () => null, revokeDevice: async () => false });
    expect((await port.messageStatus({ sub: 's1', id: 'z' })).items.map((i) => i.id)).toEqual(['z']);
  });
  it('F2: requeueFailed is subject scoped and capped per call; another subject keeps its FAILED rows', async () => {
    const o = new Owner();
    o.msg({ id: 'other', sub: 's2', dedupeKey: 'LAB_RESULT_RELEASED:r:0:X', status: 'FAILED' }); // first in line: an unscoped query would take it
    for (let i = 0; i < 8; i++) o.msg({ id: `f${i}`, sub: 's1', dedupeKey: `LAB_RESULT_RELEASED:r:${i}:E`, status: 'FAILED' });
    const out = await o.local.requeueFailed({ sub: 's1', dedupeKeyPrefix: 'LAB_RESULT_RELEASED:', idempotencyKey: k('0001'), issuedAt: NOW() });
    expect(out).toEqual({ retried: COMMS_LIMITS.requeuePerCall, delivered: COMMS_LIMITS.requeuePerCall });
    expect(o.owner_status('other')).toBe('FAILED');
    expect(o.messages.filter((m) => m.sub === 's1' && m.status === 'FAILED')).toHaveLength(8 - COMMS_LIMITS.requeuePerCall);
    expect(COMMS_LIMITS.requeuePerCall).toBeLessThanOrEqual(5);
  });
  it('F3a: a command older than 15 minutes (or from the future) is refused before any effect, so an old enable cannot replay after the 24 h record', async () => {
    const o = new Owner(); const c = (issuedAt: string) => ({ sub: 's1', channel: 'PUSH' as const, enabled: true, source: 'PATIENT' as const, idempotencyKey: k('0002'), issuedAt });
    for (const at of [new Date(Date.now() - 16 * 60_000).toISOString(), new Date(Date.now() - 25 * H).toISOString(), new Date(Date.now() + 5 * 60_000).toISOString(), 'not a date']) await expect(o.local.setPreference(c(at))).rejects.toMatchObject({ status: 400 });
    expect(o.calls.setPreference ?? 0).toBe(0);
    await expect(o.local.setPreference(c(new Date(Date.now() - 10 * 60_000).toISOString()))).resolves.toMatchObject({ enabled: true });
    expect(() => assertCommsOwnerCall('markRead', { sub: 's', id: 'i', idempotencyKey: k('0003'), issuedAt: new Date(Date.now() - 20 * 60_000).toISOString() })).toThrow(/too old/);
    expect(COMMS_LIMITS.commandMaxAgeMs).toBeLessThan(24 * H);
  });
  it('F3b: over the wire the owner does not trust `source: PATIENT` to lift a switch unless it opted in (default off); disabling and LOCAL are unaffected', async () => {
    const o = new Owner(); delete process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE;
    const h = new CommsOwnerPortHandlers(new PortRegistry(), o.local);
    const enable = { sub: 's1', channel: 'PUSH', enabled: true, source: 'PATIENT', idempotencyKey: k('0004'), issuedAt: NOW() };
    await expect(h.handler('setPreference')(enable, { port: 'comms-owner', op: 'setPreference', idempotencyKey: k('0004'), remote: true })).rejects.toMatchObject({ status: 403, code: 'COMMS_OWNER_RATCHET' });
    expect(o.calls.setPreference ?? 0).toBe(0);
    await expect(h.handler('setPreference')({ ...enable, enabled: false, idempotencyKey: k('0005') }, { port: 'comms-owner', op: 'setPreference', idempotencyKey: k('0005'), remote: true })).resolves.toMatchObject({ enabled: false });
    process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE = 'true';
    try { await expect(h.handler('setPreference')(enable, { port: 'comms-owner', op: 'setPreference', idempotencyKey: k('0004'), remote: true })).resolves.toMatchObject({ enabled: true }); } finally { delete process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE; }
  });
  it('F3d: a remote liftSuppression sits behind the same owner opt-in (default off); LOCAL lift and remote addSuppression are unaffected', async () => {
    const o = new Owner(); delete process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE;
    const h = new CommsOwnerPortHandlers(new PortRegistry(), o.local);
    const sup = await o.local.addSuppression({ market: 'EG', channel: 'WHATSAPP', reason: 'STOP', source: 'whatsapp-inbound', addressHash: 'A'.repeat(43), idempotencyKey: k('0010'), issuedAt: NOW() });
    const lift = { id: sup.suppression.id, idempotencyKey: k('0011'), issuedAt: NOW() };
    const ctx = { port: 'comms-owner', op: 'liftSuppression', idempotencyKey: k('0011'), remote: true } as const;
    await expect(h.handler('liftSuppression')(lift, ctx)).rejects.toMatchObject({ status: 403, code: 'COMMS_OWNER_RATCHET' });
    expect((await o.local.suppressionStatus({ id: sup.suppression.id }))?.suppression?.liftedAt).toBeNull(); // the row is still active: the refusal happened before any write
    process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE = 'true';
    try { await expect(h.handler('liftSuppression')(lift, ctx)).resolves.toMatchObject({ lifted: true }); } finally { delete process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE; }
    // LOCAL (ctx.remote falsy) is not gated
    const sup2 = await o.local.addSuppression({ market: 'EG', channel: 'SMS', reason: 'MANUAL', source: 'ops:u1', addressHash: 'B'.repeat(43), idempotencyKey: k('0012'), issuedAt: NOW() });
    await expect(o.local.liftSuppression({ id: sup2.suppression.id, idempotencyKey: k('0013'), issuedAt: NOW() })).resolves.toMatchObject({ lifted: true });
  });
  it('F3c: serving the port without a caller allow-list refuses to boot', () => {
    const local = { useFactory: () => ({ engagement: new Owner().engagement, store: new PrismaCommsOwnerStore(new Owner().prisma) }) };
    expect(() => CommsOwnerPortModule.register({ env: { SEPARATION_PORT_COMMS_OWNER_SERVE: 'true' }, local })).toThrow(/SEPARATION_PORT_ALLOWED_CALLERS/);
    expect(() => CommsOwnerPortModule.register({ env: { SEPARATION_PORT_COMMS_OWNER_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' }, local })).not.toThrow();
  });
  it('F4: marketingSentSince has a lower bound on since and a row cap, newest first, with truncated', async () => {
    const o = new Owner();
    for (let i = 0; i < COMMS_LIMITS.sentSince + 10; i++) o.msg({ id: `k${i}`, sub: 's1', templateId: 'MKT_1', sentAt: ago(H + i * 1000) });
    const a = await o.local.marketingSentSince({ sub: 's1', since: ago(24 * H).toISOString() });
    expect(a.sentAt).toHaveLength(COMMS_LIMITS.sentSince); expect(a.truncated).toBe(true);
    expect(a.sentAt[0]! > a.sentAt[a.sentAt.length - 1]!).toBe(true);
    expect((await o.local.marketingSentSince({ sub: 's2', since: ago(24 * H).toISOString() })).truncated).toBe(false);
    await expect(o.local.marketingSentSince({ sub: 's1', since: new Date(Date.now() - 40 * 86_400_000).toISOString() })).rejects.toMatchObject({ status: 400 });
  });
  it('M1: the prefix page size is bounded (a limit above the status page is refused, the cap itself is accepted)', () => {
    const q = { sub: 's1', dedupeKeyPrefix: 'LAB_RESULT_RELEASED:r:' };
    expect(() => assertCommsOwnerCall('messageStatus', { ...q, limit: COMMS_LIMITS.statusPage + 1 })).toThrow(/limit/);
    expect(() => assertCommsOwnerCall('messageStatus', { ...q, limit: 0 })).toThrow(/limit/);
    expect(() => assertCommsOwnerCall('messageStatus', { ...q, limit: COMMS_LIMITS.statusPage })).not.toThrow();
  });
  it('M2: noticeParams values are cut at 120 characters and only kind, ref, refType leave', async () => {
    const o = new Owner(); o.msg({ id: 'long', sub: 's1', params: { kind: 'K'.repeat(500), ref: 'R'.repeat(121), refType: 'T', other: 'x' } });
    const n = (await o.local.messageStatus({ sub: 's1', id: 'long' })).items[0]!.noticeParams!;
    expect(n.kind).toHaveLength(120); expect(n.ref).toHaveLength(120); expect(n.refType).toBe('T'); expect(Object.keys(n).sort()).toEqual(['kind', 'ref', 'refType']);
  });
});


describe.each([['local', direct], ['remote', remote]] as const)('W1 DeviceToken registry gap ops (0.97.0): %s', (_n, make) => {
  let r: Rig;
  beforeEach(async () => { r = await make(); });
  afterEach(async () => { await r.close(); });
  const dev = (id: string, sub: string, token: string, hAgo: number, revokedAt: Date | null = null): DeviceTokenRow => ({ id, sub, platform: 'IOS', token, appVersion: '1.0', locale: 'en', createdAt: ago(3 * H), lastSeenAt: ago(hAgo), revokedAt });
  it('activeDevices: active rows of that subject only, newest lastSeenAt first, token included, default take = COMMS_LIMITS.devices (<=10)', async () => {
    const o = r.owner;
    for (let i = 0; i < 12; i++) o.devices.push(dev(`kx_dev_${i}`, 's1', `tok-${i}`, (i + 1) * 1000));
    o.devices.push(dev('kx_dev_rev', 's1', 'tok-rev', 1, ago(H)));
    o.devices.push(dev('kx_dev_other', 's2', 'tok-other', 1));
    const a = await r.port.activeDevices({ sub: 's1' });
    expect(a.items).toHaveLength(COMMS_LIMITS.devices);
    expect(a.items.map((d) => d.id)).toEqual(['kx_dev_0', 'kx_dev_1', 'kx_dev_2', 'kx_dev_3', 'kx_dev_4', 'kx_dev_5', 'kx_dev_6', 'kx_dev_7', 'kx_dev_8', 'kx_dev_9']);
    expect(a.items[0]).toEqual({ id: 'kx_dev_0', platform: 'IOS', token: 'tok-0', appVersion: '1.0', locale: 'en', createdAt: expect.any(String), lastSeenAt: expect.any(String) });
    expect(a.items.some((d) => d.id === 'kx_dev_rev' || d.id === 'kx_dev_other')).toBe(false);
    expect((await r.port.activeDevices({ sub: 's1', take: 2 })).items.map((d) => d.id)).toEqual(['kx_dev_0', 'kx_dev_1']);
    expect((await r.port.activeDevices({ sub: 's3' })).items).toEqual([]);
    expect(COMMS_LIMITS.devices).toBeLessThanOrEqual(10);
    await expect(r.port.activeDevices({ sub: 's1', take: COMMS_LIMITS.devices + 1 })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.activeDevices({ sub: 's1', take: 0 })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.activeDevices({} as never)).rejects.toMatchObject({ status: 400 });
  });
  it('listDevices: the presented view never carries the push token; active only, newest first', async () => {
    const o = r.owner;
    o.devices.push(dev('kx_dev_a', 's1', 'tok-secret-a', 5000), dev('kx_dev_b', 's1', 'tok-secret-b', 1000), dev('kx_dev_c', 's1', 'tok-secret-c', 1, ago(H)), dev('kx_dev_d', 's2', 'tok-secret-d', 1));
    const a = await r.port.listDevices({ sub: 's1' });
    expect(a.items.map((d) => d.id)).toEqual(['kx_dev_b', 'kx_dev_a']);
    expect(a.items[0]).toEqual({ id: 'kx_dev_b', platform: 'IOS', appVersion: '1.0', locale: 'en', createdAt: expect.any(String), lastSeenAt: expect.any(String) });
    expect(JSON.stringify(a)).not.toContain('tok-secret');
    expect(Object.keys(a.items[0]!)).not.toContain('token');
    expect((await r.port.listDevices({ sub: 's3' })).items).toEqual([]);
    // kimi non-blocking note 2: listDevices validates `take` like activeDevices (1..COMMS_LIMITS.devices)
    expect((await r.port.listDevices({ sub: 's1', take: 1 })).items.map((d) => d.id)).toEqual(['kx_dev_b']);
    await expect(r.port.listDevices({ sub: 's1', take: 0 })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.listDevices({ sub: 's1', take: -1 })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.listDevices({ sub: 's1', take: 1.5 })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.listDevices({ sub: 's1', take: COMMS_LIMITS.devices + 1 })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.listDevices({} as never)).rejects.toMatchObject({ status: 400 });
  });
  it('devicesByIds: active rows for the requested ids AND subject only, token included, bounded ids (1..COMMS_LIMITS.deviceIds, distinct safe ids)', async () => {
    const o = r.owner;
    o.devices.push(dev('kx_dev_1', 's1', 'tok-1', 5000), dev('kx_dev_2', 's1', 'tok-2', 1000), dev('kx_dev_3', 's2', 'tok-3', 1), dev('kx_dev_4', 's1', 'tok-4', 1, ago(H)));
    const a = await r.port.devicesByIds({ sub: 's1', ids: ['kx_dev_2', 'kx_dev_1', 'kx_dev_3', 'kx_dev_4', 'kx_dev_missing'] });
    expect(a.items.map((d) => d.id)).toEqual(['kx_dev_2', 'kx_dev_1']);
    expect(a.items[0]).toMatchObject({ id: 'kx_dev_2', token: 'tok-2', platform: 'IOS' });
    expect(JSON.stringify(a)).not.toContain('tok-3'); // F2: another subject's id is omitted even when explicitly named
    expect((await r.port.devicesByIds({ sub: 's2', ids: ['kx_dev_2', 'kx_dev_3'] })).items.map((d) => d.id)).toEqual(['kx_dev_3']);
    expect((await r.port.devicesByIds({ sub: 's3', ids: ['kx_dev_1', 'kx_dev_2'] })).items).toEqual([]);
    await expect(r.port.devicesByIds({ ids: ['kx_dev_1'] } as never)).rejects.toMatchObject({ status: 400 }); // F2: sub is required
    await expect(r.port.devicesByIds({ sub: 's1', ids: [] })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.devicesByIds({ sub: 's1', ids: ['kx_dev_1', 'kx_dev_1'] })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.devicesByIds({ sub: 's1', ids: Array.from({ length: COMMS_LIMITS.deviceIds + 1 }, (_, i) => `kx_dev_${i}`) })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.devicesByIds({ sub: 's1', ids: ['bad id!'] })).rejects.toMatchObject({ status: 400 });
  });
  it('deviceById: an active row of id+sub answers { id } only; another subject or a revoked row reads like a missing device', async () => {
    const o = r.owner;
    o.devices.push(dev('kx_dev_1', 's1', 'tok-1', 1), dev('kx_dev_2', 's2', 'tok-2', 1), dev('kx_dev_3', 's1', 'tok-3', 1, ago(H)));
    expect(await r.port.deviceById({ id: 'kx_dev_1', sub: 's1' })).toMatchObject({ device: { id: 'kx_dev_1' } });
    expect(JSON.stringify(await r.port.deviceById({ id: 'kx_dev_1', sub: 's1' }))).not.toContain('tok-1');
    expect((await r.port.deviceById({ id: 'kx_dev_2', sub: 's1' })).device).toBeNull();
    expect((await r.port.deviceById({ id: 'kx_dev_3', sub: 's1' })).device).toBeNull();
    expect((await r.port.deviceById({ id: 'kx_dev_missing', sub: 's1' })).device).toBeNull();
    await expect(r.port.deviceById({ id: 'kx_dev_1' } as never)).rejects.toMatchObject({ status: 400 });
  });
  it('revokeDevice by id and by token: subject-scoped by id, token standalone; only the matching active row is revoked; a second revoke answers false', async () => {
    const o = r.owner;
    o.devices.push(dev('kx_dev_1', 's1', 'token-0001-sample', 1), dev('kx_dev_2', 's2', 'token-0002-sample', 1), dev('kx_dev_3', 's1', 'token-0003-sample', 1), dev('kx_dev_4', 's1', 'token-0004-sample', 1, ago(H)));
    // F2: a wrong-subject id revokes nothing and leaves the other subject's row active
    expect((await r.port.revokeDevice({ id: 'kx_dev_2', sub: 's1', idempotencyKey: 'devrev-key-0010', issuedAt: NOW() })).revoked).toBe(false);
    expect(o.devices.find((d) => d.id === 'kx_dev_2')!.revokedAt).toBeNull();
    const byId = await r.port.revokeDevice({ id: 'kx_dev_1', sub: 's1', idempotencyKey: 'devrev-key-0001', issuedAt: NOW() });
    expect(byId.revoked).toBe(true);
    expect(o.devices.find((d) => d.id === 'kx_dev_1')!.revokedAt).toBeInstanceOf(Date);
    expect(o.devices.find((d) => d.id === 'kx_dev_2')!.revokedAt).toBeNull();
    expect((await r.port.revokeDevice({ id: 'kx_dev_1', sub: 's1', idempotencyKey: 'devrev-key-0002', issuedAt: NOW() })).revoked).toBe(false);
    expect((await r.port.revokeDevice({ token: 'token-0003-sample', idempotencyKey: 'devrev-key-0003', issuedAt: NOW() })).revoked).toBe(true);
    expect(o.devices.find((d) => d.id === 'kx_dev_3')!.revokedAt).toBeInstanceOf(Date);
    expect(o.devices.find((d) => d.id === 'kx_dev_2')!.revokedAt).toBeNull();
    expect((await r.port.revokeDevice({ token: 'token-0004-sample', idempotencyKey: 'devrev-key-0004', issuedAt: NOW() })).revoked).toBe(false); // already revoked: nothing active
    expect((await r.port.revokeDevice({ id: 'kx_dev_missing', sub: 's1', idempotencyKey: 'devrev-key-0005', issuedAt: NOW() })).revoked).toBe(false);
    // exactly one of id / token; id requires sub; out-of-band tokens refused
    for (const bad of [{}, { id: 'kx_dev_2' }, { id: 'kx_dev_2', token: 'token-0002-sample', sub: 's2' }, { id: 'bad id!', sub: 's1' }, { token: 'short' }, { token: 'x'.repeat(4097) }])
      await expect(r.port.revokeDevice({ ...(bad as object), idempotencyKey: 'devrev-key-0006', issuedAt: NOW() } as never)).rejects.toMatchObject({ status: 400 });
    expect(o.devices.find((d) => d.id === 'kx_dev_2')!.revokedAt).toBeNull();
  });
  it('F1: revokeDevice accepts every token registration can store (16..4096 characters, no character rule); long and space-containing tokens revoke', async () => {
    const o = r.owner;
    const longTok = 'L'.repeat(4096); const spaced = 'tok with spaces 0123456789 ABCDEF';
    o.devices.push(dev('kx_dev_long', 's1', longTok, 1), dev('kx_dev_space', 's1', spaced, 2));
    expect((await r.port.revokeDevice({ token: longTok, idempotencyKey: 'devrev-key-0020', issuedAt: NOW() })).revoked).toBe(true);
    expect(o.devices.find((d) => d.id === 'kx_dev_long')!.revokedAt).toBeInstanceOf(Date);
    expect((await r.port.revokeDevice({ token: spaced, idempotencyKey: 'devrev-key-0021', issuedAt: NOW() })).revoked).toBe(true);
    expect(o.devices.find((d) => d.id === 'kx_dev_space')!.revokedAt).toBeInstanceOf(Date);
    await expect(r.port.revokeDevice({ token: 'short', idempotencyKey: 'devrev-key-0022', issuedAt: NOW() })).rejects.toMatchObject({ status: 400 });
    await expect(r.port.revokeDevice({ token: 'x'.repeat(4097), idempotencyKey: 'devrev-key-0023', issuedAt: NOW() })).rejects.toMatchObject({ status: 400 });
  });
  it('revokeDevice is a keyed command: the idempotency key and a fresh issuedAt are required, and a stale command is refused before any write', async () => {
    const o = r.owner; o.devices.push(dev('kx_dev_1', 's1', 'tok-1', 1));
    await expect(r.port.revokeDevice({ id: 'kx_dev_1', sub: 's1' } as never)).rejects.toMatchObject({ status: 400 });
    await expect(r.port.revokeDevice({ id: 'kx_dev_1', sub: 's1', idempotencyKey: 'devrev-key-0001', issuedAt: new Date(Date.now() - 20 * 60_000).toISOString() })).rejects.toMatchObject({ status: 400 });
    expect(o.devices[0]!.revokedAt).toBeNull();
    expect(COMMS_OWNER_OPS.revokeDevice).toBe(true);
    expect(COMMS_OWNER_OPS.activeDevices).toBe(false); expect(COMMS_OWNER_OPS.listDevices).toBe(false); expect(COMMS_OWNER_OPS.devicesByIds).toBe(false); expect(COMMS_OWNER_OPS.deviceById).toBe(false);
  });
});

describe('W1 DeviceToken registry: ratchet and privacy', () => {
  it('a remote revokeDevice is restrict-only and is NOT behind the allow-remote-enable opt-in (unlike enable/lift)', async () => {
    const o = new Owner(); delete process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE;
    o.devices.push({ id: 'kx_dev_1', sub: 's1', platform: 'IOS', token: 'tok-1', appVersion: null, locale: null, createdAt: new Date(), lastSeenAt: new Date(), revokedAt: null });
    const h = new CommsOwnerPortHandlers(new PortRegistry(), o.local);
    const c = { id: 'kx_dev_1', sub: 's1', idempotencyKey: 'devrev-key-0010', issuedAt: NOW() };
    await expect(h.handler('revokeDevice')(c, { port: 'comms-owner', op: 'revokeDevice', idempotencyKey: 'devrev-key-0010', remote: true })).resolves.toMatchObject({ revoked: true });
    expect(o.devices[0]!.revokedAt).toBeInstanceOf(Date);
  });
  it('the revokeDevice key recipe carries only the nonce (never a token or an id)', () => {
    const k = commsOwnerKey.revokeDevice('nonce-1');
    expect(k).toBe('comms-devrev:nonce-1');
    expect(k).not.toMatch(/tok|kx_dev/);
  });
});
