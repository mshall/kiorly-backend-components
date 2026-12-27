/** A0G-06 P1b: RemoteJitGrantReader over the real signed HTTP port: parity with the local reader, strict signed-envelope verification, fail-closed transport, replay and zero cache. */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomBytes } from 'node:crypto';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { KIORLY_HEADERS } from '@kiorly/contracts';
import { HttpPortTransport, MemoryPortStateStore, PortRegistry, PortServerController } from '../service-ports/service-ports-public';
import { LocalJitGrantReader } from './local-jit-grant-reader';
import { RemoteJitGrantReader } from './remote-jit-grant-reader';
import { JitGrantPortHandlers } from './jit-grant-port-handlers';
import { JitGrantPortError, signJitGrantsResult } from './jit-grant-envelope';
import { JIT_GRANT_ERROR, type JitGrantScope, type JitReaderGrant } from '../common/ports/jit-grant-port';

const SECRET = randomBytes(24).toString('hex');
const OTHER_SECRET = randomBytes(24).toString('hex');
const SUB = 'admin-jit';
const future = (ms = 3_600_000) => new Date(Date.now() + ms);

const ENV_KEYS = ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_SECRET_PREVIOUS', 'SEPARATION_PORT_JIT_GRANT_OWNER_SERVE', 'SEPARATION_PORT_ALLOWED_CALLERS', 'SEPARATION_PORT_CALLER', 'KIORLY_SERVICE_ROLE', 'KIORLY_PORT_TRANSPORT', 'CONTROL_CENTER_JIT_CACHE_MS'];
let savedEnv: Record<string, string | undefined> = {};
beforeEach(() => { savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]])); for (const k of ENV_KEYS) delete process.env[k]; });
afterEach(() => { for (const k of ENV_KEYS) { if (savedEnv[k] === undefined) delete process.env[k]; else process.env[k] = savedEnv[k]; } });

type WireGrant = { id: string; roles: string[]; grantedBy: string; expiresAt: string; scopeProduct: string | null; scopeMarket: string | null; scopeVertical: string | null; scopeOrgId: string | null };
const wireGrant = (over: Partial<WireGrant> & { reason?: string } = {}): WireGrant => ({
  id: 'g1', roles: ['marketplace_super_admin'], grantedBy: 'approver_1', expiresAt: future().toISOString(),
  scopeProduct: null, scopeMarket: null, scopeVertical: null, scopeOrgId: null, ...over,
});
const row = (over: Record<string, unknown> = {}) => ({
  id: 'g1', granteeSub: SUB, grantedBy: 'approver_1', grantedRoles: ['marketplace_super_admin'], reason: 'unit cover', status: 'ACTIVE', expiresAt: future(), revokedAt: null as Date | null,
  scopeProduct: null as string | null, scopeMarket: null as string | null, scopeVertical: null as string | null, scopeOrgId: null as string | null, ...over,
});
function fakePrisma(rows: any[]) {
  return {
    controlCenterJitGrant: {
      findMany: async (args: any) => {
        const w = args.where;
        let out = rows.filter((g) => (w.granteeSub === undefined || g.granteeSub === w.granteeSub)
          && (w.status === undefined || g.status === w.status)
          && (w.revokedAt === undefined || g.revokedAt === w.revokedAt)
          && (!w.expiresAt?.gt || (g.expiresAt instanceof Date && g.expiresAt.getTime() > w.expiresAt.gt.getTime())));
        const ords = Array.isArray(args.orderBy) ? args.orderBy : [args.orderBy];
        out = [...out].sort((a, b) => {
          for (const o of ords) {
            const [k, dir] = Object.entries(o)[0] as [string, string];
            const av = a[k]; const bv = b[k];
            const cmp = av instanceof Date ? av.getTime() - bv.getTime() : av < bv ? -1 : av > bv ? 1 : 0;
            if (cmp) return dir === 'desc' ? -cmp : cmp;
          }
          return 0;
        });
        return typeof args.take === 'number' ? out.slice(0, args.take) : out;
      },
    },
  };
}

const clientEnv = (extra: Record<string, string | undefined> = {}) => ({
  SEPARATION_PEER_SHARED_URL: 'http://owner.invalid', SEPARATION_PORT_SECRET: SECRET, KIORLY_SERVICE_ROLE: 'marketplace', SEPARATION_PORT_CALLER: 'marketplace', ...extra,
});
const transportFor = (env: Record<string, string | undefined>, fetchImpl?: typeof fetch) => new HttpPortTransport({
  env, retries: 0, retryBudget: false, deadlineMs: 500, breakerScope: 'op-class', breakerThreshold: 5, breakerResetMs: 15_000, ...(fetchImpl ? { fetchImpl } : {}),
});
const remoteFor = (env: Record<string, string | undefined>, fetchImpl?: typeof fetch) => new RemoteJitGrantReader(transportFor(env, fetchImpl), env);
const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });

type Owner = { env: Record<string, string | undefined>; remote: RemoteJitGrantReader; local: LocalJitGrantReader; recordings: Array<{ headers: Record<string, any>; body: string; url: string }>; baseUrl: string; close: () => Promise<void> };
async function startOwner(rows: any[]): Promise<Owner> {
  process.env.SEPARATION_PORT_SECRET = SECRET;
  process.env.SEPARATION_PORT_JIT_GRANT_OWNER_SERVE = 'true';
  delete process.env.SEPARATION_PORT_ALLOWED_CALLERS;
  delete process.env.SEPARATION_PORT_SECRET_PREVIOUS;
  const registry = new PortRegistry();
  const local = new LocalJitGrantReader(fakePrisma(rows) as never);
  const handlers = new JitGrantPortHandlers(registry, local, { SEPARATION_PORT_SECRET: SECRET });
  handlers.onModuleInit();
  const ctl = new PortServerController(registry, new MemoryPortStateStore());
  const recordings: Owner['recordings'] = [];
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', async () => {
      const raw = Buffer.concat(chunks);
      recordings.push({ headers: { ...req.headers }, body: raw.toString('utf8'), url: req.url ?? '' });
      let body: any; try { body = JSON.parse(raw.toString('utf8')); } catch { body = {}; }
      const m = /^\/api\/v1\/internal\/ports\/([^/]+)\/([^/]+)$/.exec(req.url ?? '');
      const resShim: any = {
        statusCode: 200, status(n: number) { this.statusCode = n; return this; },
        json(b: unknown) { res.statusCode = this.statusCode; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(b)); return this; },
        setHeader(k: string, v: any) { res.setHeader(k, v); },
      };
      try { await ctl.handle(m?.[1] as never, m?.[2] as never, { rawBody: raw, headers: req.headers, body }, resShim); }
      catch { if (!res.headersSent) { res.statusCode = 500; res.end(JSON.stringify({ code: 'TEST_SERVER_ERROR' })); } }
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
  const port = (server.address() as AddressInfo).port;
  const baseUrl = `http://127.0.0.1:${port}`;
  const env = clientEnv({ SEPARATION_PEER_SHARED_URL: baseUrl });
  const remote = new RemoteJitGrantReader(transportFor(env), env);
  return { env, remote, local, recordings, baseUrl, close: async () => { await new Promise<void>((resolve) => server.close(() => resolve())); } };
}

describe('RemoteJitGrantReader over real signed HTTP (contract parity with the owner evaluator)', () => {
  it('returns the identical grant list as LocalJitGrantReader across valid, refused, ineligible, foreign-scope and dead rows', async () => {
    const rows = [
      row({ id: 'valid-eg', scopeMarket: 'EG', expiresAt: new Date(Date.now() + 3_000_000) }),
      row({ id: 'valid-multi', grantedRoles: ['marketplace_super_admin', 'business_super_admin'], scopeMarket: 'eg', expiresAt: new Date(Date.now() + 3_500_000) }),
      row({ id: 'self', grantedBy: SUB }),
      row({ id: 'empty-granter', grantedBy: '' }),
      row({ id: 'short-reason', reason: 'ab' }),
      row({ id: 'mixed-roles', grantedRoles: ['marketplace_super_admin', 'platform_owner', 'clinician'], expiresAt: new Date(Date.now() + 4_000_000) }),
      row({ id: 'ineligible-only', grantedRoles: ['platform_owner', 'super_admin'] }),
      row({ id: 'sa', scopeMarket: 'SA' }),
      row({ id: 'revoked', revokedAt: new Date() }),
      row({ id: 'expired', expiresAt: new Date(Date.now() - 1000) }),
      row({ id: 'pending', status: 'PENDING_APPROVAL' }),
    ];
    const owner = await startOwner(rows);
    try {
      const scope: JitGrantScope = { market: 'EG' };
      const localGrants = await owner.local.activeGrantsFor(SUB, scope);
      const remoteGrants = await owner.remote.activeGrantsFor(SUB, scope);
      expect(remoteGrants).toEqual(localGrants);
      expect(remoteGrants.map((g) => g.id)).toEqual(['valid-eg', 'valid-multi', 'mixed-roles']);
      expect(remoteGrants.find((g) => g.id === 'valid-multi')?.roles).toEqual(['marketplace_super_admin', 'business_super_admin']);
      expect(remoteGrants.find((g) => g.id === 'mixed-roles')?.roles).toEqual(['marketplace_super_admin']);
      expect(JSON.stringify(remoteGrants)).not.toContain('unit cover');
    } finally { await owner.close(); }
  });

  it('caps 21 qualifying rows to 20 in deterministic (expiresAt asc, id asc) order', async () => {
    const base = Date.now() + 60_000;
    const rows = Array.from({ length: 21 }, (_, i) => row({ id: `g-${String(i).padStart(2, '0')}`, expiresAt: new Date(base + i * 1_000) }));
    const owner = await startOwner(rows);
    try {
      const remote = await owner.remote.activeGrantsFor(SUB, {});
      const local = await owner.local.activeGrantsFor(SUB, {});
      expect(remote).toHaveLength(20);
      expect(remote).toEqual(local);
      expect(remote.map((g) => g.id)).not.toContain('g-20');
    } finally { await owner.close(); }
  });

  it('revocation is honoured on the very next request (zero client cache, even with CONTROL_CENTER_JIT_CACHE_MS=30000)', async () => {
    process.env.CONTROL_CENTER_JIT_CACHE_MS = '30000';
    const rows = [row({ id: 'to-revoke' })];
    const owner = await startOwner(rows);
    try {
      expect((await owner.remote.activeGrantsFor(SUB, {})).map((g) => g.id)).toEqual(['to-revoke']);
      rows[0].revokedAt = new Date();
      expect(await owner.remote.activeGrantsFor(SUB, {})).toEqual([]);
    } finally { await owner.close(); }
  });

  it('two sequential calls use two distinct nonces; replaying a captured signed request returns 409 REPLAYED', async () => {
    const owner = await startOwner([row()]);
    try {
      await owner.remote.activeGrantsFor(SUB, {});
      await owner.remote.activeGrantsFor(SUB, {});
      expect(owner.recordings).toHaveLength(2);
      const nonceHeader = KIORLY_HEADERS.nonce.toLowerCase();
      expect(owner.recordings[0].headers[nonceHeader]).toBeTruthy();
      expect(owner.recordings[0].headers[nonceHeader]).not.toBe(owner.recordings[1].headers[nonceHeader]);
      const r = owner.recordings[0];
      const replay = await fetch(`${owner.baseUrl}${r.url}`, { method: 'POST', headers: r.headers as Record<string, string>, body: r.body });
      expect(replay.status).toBe(409);
      expect(await replay.json()).toMatchObject({ code: 'REPLAYED' });
    } finally { await owner.close(); }
  });
});

describe('RemoteJitGrantReader fail-closed matrix: every failure is a typed 503, never a grant, never a retry storm', () => {
  const rejects = async (reader: RemoteJitGrantReader, code?: string) => {
    const e: any = await reader.activeGrantsFor('userA', {}).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(JitGrantPortError);
    expect(e.status).toBe(503);
    expect([JIT_GRANT_ERROR.UNAVAILABLE, JIT_GRANT_ERROR.ENVELOPE_INVALID]).toContain(e.code);
    if (code) expect(e.code).toBe(code);
    expect(String(e.message)).not.toContain(SECRET);
    return e as JitGrantPortError;
  };

  it.each([
    ['network error', async () => { throw new TypeError('fetch failed'); }],
    ['timeout', async () => { throw Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }); }],
    ['500', async () => jsonResponse({ code: 'INTERNAL' }, 500)],
    ['503', async () => jsonResponse({ code: 'UNAVAILABLE' }, 503)],
    ['429', async () => jsonResponse({ code: 'RATE_LIMITED' }, 429)],
    ['404 PORT_NOT_SERVED', async () => jsonResponse({ code: 'PORT_NOT_SERVED' }, 404)],
    ['400 JIT_GRANT_BAD_INPUT', async () => jsonResponse({ code: 'JIT_GRANT_BAD_INPUT' }, 400)],
    ['401 BAD_SIGNATURE', async () => jsonResponse({ code: 'BAD_SIGNATURE' }, 401)],
    ['403 CALLER_NOT_ALLOWED', async () => jsonResponse({ code: 'CALLER_NOT_ALLOWED' }, 403)],
    ['409 REPLAYED', async () => jsonResponse({ code: 'REPLAYED' }, 409)],
    ['501 PORT_OP_NOT_WIRED', async () => jsonResponse({ code: 'PORT_OP_NOT_WIRED' }, 501)],
  ])('%s rejects with 503 JIT_GRANT_UNAVAILABLE', async (_name, fetchImpl) => {
    const e = await rejects(remoteFor(clientEnv(), fetchImpl as unknown as typeof fetch), JIT_GRANT_ERROR.UNAVAILABLE);
    expect(e.message).not.toContain('fetch failed');
    expect(e.message).not.toContain('INTERNAL');
  });

  it.each([
    ['200 malformed JSON', async () => new Response('not json at all', { status: 200 })],
    ['200 empty body', async () => new Response('', { status: 200 })],
    ['200 missing result', async () => jsonResponse({})],
    ['200 result null', async () => jsonResponse({ result: null })],
    ['200 wrong shape', async () => jsonResponse({ result: { grants: [], sig: 'x' } })],
  ])('%s rejects with 503 JIT_ENVELOPE_INVALID', async (_name, fetchImpl) => {
    await rejects(remoteFor(clientEnv(), fetchImpl as unknown as typeof fetch), JIT_GRANT_ERROR.ENVELOPE_INVALID);
  });

  it('a transport failure makes exactly ONE fetch call (no transport retries on the auth path)', async () => {
    const fetchImpl = jest.fn(async () => { throw Object.assign(new Error('timeout'), { name: 'TimeoutError' }); });
    await rejects(remoteFor(clientEnv(), fetchImpl as unknown as typeof fetch), JIT_GRANT_ERROR.UNAVAILABLE);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('invalid local input is refused before any fetch (400 JIT_GRANT_BAD_INPUT contract error)', async () => {
    const fetchImpl = jest.fn(async () => jsonResponse({ result: {} }));
    const reader = remoteFor(clientEnv(), fetchImpl as unknown as typeof fetch);
    for (const [sub, scope] of [['', {}], ['bad sub', {}], ['ok', { workspace: 'admin' }], ['ok', { market: 'x'.repeat(30) }]] as Array<[string, unknown]>) {
      const e: any = await reader.activeGrantsFor(sub, scope as JitGrantScope).catch((x: unknown) => x);
      expect(e.status).toBe(400);
      expect(e.code).toBe('JIT_GRANT_BAD_INPUT');
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });
});

describe('RemoteJitGrantReader envelope forgery / tamper / rotation (valid transport, attacker-crafted inner payload)', () => {
  const stub = (result: unknown) => remoteFor(clientEnv(), (async () => jsonResponse({ result })) as unknown as typeof fetch);
  const envelopeFor = (sub: string, scope: JitGrantScope, grants: unknown[], opts: { secret?: string; nowMs?: number; ttlMs?: number } = {}) =>
    signJitGrantsResult({ sub, scope, grants: grants as JitReaderGrant[], secret: opts.secret ?? SECRET, nowMs: opts.nowMs ?? Date.now(), ...(opts.ttlMs ? { ttlMs: opts.ttlMs } : {}) });

  it('valid empty answer resolves [] normally (owner confirmed no elevation)', async () => {
    const e = envelopeFor('userA', {}, []);
    await expect(stub(e).activeGrantsFor('userA', {})).resolves.toEqual([]);
  });

  it('valid signature for another subject or another scope is refused for THIS request', async () => {
    const forA = envelopeFor('userA', {}, [wireGrant()]);
    await expect(stub(forA).activeGrantsFor('userB', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
    const forSA = envelopeFor('userA', { market: 'SA' }, [wireGrant({ scopeMarket: 'SA' })]);
    await expect(stub(forSA).activeGrantsFor('userA', { market: 'EG' })).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
  });

  it('flipped sig hex, wrong secret or tampered payload is refused', async () => {
    const good = envelopeFor('userA', {}, [wireGrant()]);
    const flipped = { ...good, sig: (good.sig[0] === 'a' ? 'b' : 'a') + good.sig.slice(1) };
    await expect(stub(flipped).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
    await expect(stub(envelopeFor('userA', {}, [wireGrant()], { secret: OTHER_SECRET })).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
    const tampered = { ...good, result: { grants: [wireGrant({ grantedBy: 'attacker' })] } };
    await expect(stub(tampered).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
  });

  it('previous secret in the rotation window is accepted; removed from configuration it is refused', async () => {
    const old = envelopeFor('userA', {}, [wireGrant()], { secret: SECRET });
    const rotating = clientEnv({ SEPARATION_PORT_SECRET: OTHER_SECRET, SEPARATION_PORT_SECRET_PREVIOUS: SECRET });
    await expect(remoteFor(rotating, (async () => jsonResponse({ result: old })) as unknown as typeof fetch).activeGrantsFor('userA', {})).resolves.toHaveLength(1);
    const onlyNew = clientEnv({ SEPARATION_PORT_SECRET: OTHER_SECRET });
    await expect(remoteFor(onlyNew, (async () => jsonResponse({ result: old })) as unknown as typeof fetch).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
  });

  it.each([
    ['elevatable check: platform_owner', { roles: ['platform_owner'] }],
    ['elevatable check: clinician', { roles: ['clinician'] }],
    ['empty roles', { roles: [] }],
    ['extra reason key', { reason: 'smuggled justification' }],
    ['grantedBy equals sub', { grantedBy: 'userA' }],
    ['empty grantedBy', { grantedBy: '' }],
    ['expired item', { expiresAt: new Date(Date.now() - 1000).toISOString() }],
    ['scope mismatch item', { scopeMarket: 'SA' }],
  ])('valid HMAC but bad item (%s) refuses the WHOLE envelope', async (_name, over) => {
    const e = envelopeFor('userA', {}, [wireGrant(over as Partial<WireGrant>)]);
    await expect(stub(e).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
  });

  it('duplicate grant ids or more than 20 items refuse the whole envelope', async () => {
    const dup = envelopeFor('userA', {}, [wireGrant({ id: 'dup' }), wireGrant({ id: 'dup' })]);
    await expect(stub(dup).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
    const many = envelopeFor('userA', {}, Array.from({ length: 21 }, (_, i) => wireGrant({ id: `g${i}` })));
    await expect(stub(many).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
  });

  it('an envelope whose issuedAt is in the future beyond skew or already expired is refused (freshness, not just signature)', async () => {
    const expired = envelopeFor('userA', {}, [wireGrant()], { nowMs: Date.now() - 20_000, ttlMs: 15_000 });
    await expect(stub(expired).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
    const futureIssued = envelopeFor('userA', {}, [wireGrant()], { nowMs: Date.now() + 10_000, ttlMs: 15_000 });
    await expect(stub(futureIssued).activeGrantsFor('userA', {})).rejects.toMatchObject({ status: 503, code: JIT_GRANT_ERROR.ENVELOPE_INVALID });
  });
});
