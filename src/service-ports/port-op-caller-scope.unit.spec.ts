/**
 * Q-807 (follow-up to PR 271 / S2): caller authorization for the account-lockout lever `patient-identity.offboardingRevokeAccess`.
 *
 * Gap closed: the port server enforced `SEPARATION_PORT_ALLOWED_CALLERS` only when it was non-empty (`if (allow.length && ...)`), so an empty list let any
 * holder of the pair secret through, and the list was per caller, not per operation (a caller allowed for `delegationDecision` could also call revoke).
 *
 * New contract: `SEPARATION_PORT_OP_ALLOWED_CALLERS` (JSON `{"<port>.<op>": ["caller", ...]}`) adds a per-operation caller scope. Ops in
 * `CALLER_SCOPED_OPS` (today only `patient-identity.offboardingRevokeAccess`) FAIL CLOSED: the verified caller is accepted only when the global
 * `SEPARATION_PORT_ALLOWED_CALLERS` is non-empty, the per-op entry exists and is non-empty, and the caller is on both lists. `assertPortCallerPolicy`
 * (called at the top of `assertPortTransportConfig`, i.e. the service boot check) validates the op map whenever it is set and refuses to boot a serving
 * `patient-identity` process without that scope. Non-scoped ops keep today's behaviour; a per-op entry, when present, intersects with the global list.
 * Malformed configuration is fail-closed (start-up error; 403 CALLER_NOT_ALLOWED at request time) and error messages never echo a value.
 *
 * Synthetic inputs only; no DB, no network. The order of port-server checks is asserted: signature (401) -> caller policy (403) -> nonce (409) ->
 * idempotency key (400) -> handler.
 */
import { randomBytes } from 'node:crypto';
import { KIORLY_HEADERS } from '@kiorly/contracts';
import { PortServerController } from './port-server';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { IDEMPOTENCY_HEADER, signPortRequest } from './port-signing';
import { PORT_PATH_PREFIX } from './service-ports-public';
import type { PortName } from './port-contract';
import {
  CALLER_SCOPED_OPS, OP_ALLOWED_CALLERS_FLAG, allowedCallers, assertPortCallerPolicy, assertPortTransportConfig, callerAllowedForOp, opAllowedCallers,
} from '../common/ports/port-config';

const PORT = 'patient-identity';
const REVOKE = 'patient-identity.offboardingRevokeAccess';
const DECISION = 'patient-identity.delegationDecision';
const OP_ENV = { [OP_ALLOWED_CALLERS_FLAG]: JSON.stringify({ [REVOKE]: ['marketplace'], [DECISION]: ['provider'] }) };
const BOTH = 'marketplace,provider';
const env = (over: Record<string, string | undefined> = {}): Record<string, string | undefined> => ({
  SEPARATION_PORT_ALLOWED_CALLERS: BOTH, ...OP_ENV, ...over,
});
const scope = (map: Record<string, string[]> | string): string => (typeof map === 'string' ? map : JSON.stringify(map));

const SECRET = randomBytes(24).toString('hex');
const KEYS = ['SEPARATION_PORT_SECRET', `SEPARATION_PORT_${PORT.toUpperCase().replace(/-/g, '_')}_SERVE`, 'SEPARATION_PORT_ALLOWED_CALLERS', OP_ALLOWED_CALLERS_FLAG];

describe('Q-807 per-operation caller scope: helpers and start-up policy', () => {
  it('names only the scoped op and exposes the flag', () => {
    expect(OP_ALLOWED_CALLERS_FLAG).toBe('SEPARATION_PORT_OP_ALLOWED_CALLERS');
    expect(CALLER_SCOPED_OPS).toEqual({ 'patient-identity': ['offboardingRevokeAccess'] });
  });

  it('non-scoped ops keep the existing optional global allow-list; unset accepts any holder of the pair secret', () => {
    expect(callerAllowedForOp('service-handle-provider', 'read', 'provider', {})).toBe(true);
    expect(callerAllowedForOp('service-handle-provider', 'read', 'marketplace', { SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' })).toBe(true);
    expect(callerAllowedForOp('service-handle-provider', 'read', 'provider', { SEPARATION_PORT_ALLOWED_CALLERS: 'marketplace' })).toBe(false);
  });

  it('a per-op entry for a non-scoped op intersects with the global list and an empty entry allows nobody', () => {
    const readScope = (list: string[]) => ({ SEPARATION_PORT_ALLOWED_CALLERS: BOTH, [OP_ALLOWED_CALLERS_FLAG]: scope({ 'service-handle-provider.read': list }) });
    expect(callerAllowedForOp('service-handle-provider', 'read', 'provider', readScope(['provider']))).toBe(true);
    expect(callerAllowedForOp('service-handle-provider', 'read', 'marketplace', readScope(['provider']))).toBe(false);
    for (const caller of ['marketplace', 'provider', 'shared']) expect(callerAllowedForOp('service-handle-provider', 'read', caller, readScope([]))).toBe(false);
    // global unset + per-op entry: the per-op list alone restricts (non-scoped op)
    expect(callerAllowedForOp('service-handle-provider', 'read', 'provider', { [OP_ALLOWED_CALLERS_FLAG]: scope({ 'service-handle-provider.read': ['provider'] }) })).toBe(true);
    expect(callerAllowedForOp('service-handle-provider', 'read', 'marketplace', { [OP_ALLOWED_CALLERS_FLAG]: scope({ 'service-handle-provider.read': ['provider'] }) })).toBe(false);
  });

  it('the revoke op fails closed: global AND non-empty per-op list AND the caller on both', () => {
    const cases: Array<[string, Record<string, string | undefined>, boolean]> = [
      ['nothing configured', {}, false],
      ['global only', { SEPARATION_PORT_ALLOWED_CALLERS: BOTH }, false],
      ['global unset, scope set', { [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: ['marketplace'] }) }, false],
      ['global empty, scope set', { SEPARATION_PORT_ALLOWED_CALLERS: '', [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: ['marketplace'] }) }, false],
      ['global set, scope empty', env({ [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: [] }) }), false],
      ['global set, scope missing', env({ [OP_ALLOWED_CALLERS_FLAG]: scope({ [DECISION]: ['provider'] }) }), false],
      ['caller on both lists', env(), true],
      ['caller in scope only (not global)', env({ SEPARATION_PORT_ALLOWED_CALLERS: 'provider' }), false],
      ['caller in global only (not scope)', env({ SEPARATION_PORT_OP_ALLOWED_CALLERS: scope({ [REVOKE]: ['provider'] }) }), false],
    ];
    for (const [name, e, expected] of cases) {
      expect([name, callerAllowedForOp(PORT, 'offboardingRevokeAccess', 'marketplace', e)]).toEqual([name, expected]);
    }
    for (const caller of ['provider', 'shared', 'all']) expect(callerAllowedForOp(PORT, 'offboardingRevokeAccess', caller, env())).toBe(false);
  });

  it('a caller allowed for op A (delegationDecision) is rejected for the revoke op', () => {
    expect(callerAllowedForOp(PORT, 'delegationDecision', 'provider', env())).toBe(true);
    expect(callerAllowedForOp(PORT, 'offboardingRevokeAccess', 'provider', env())).toBe(false);
    expect(callerAllowedForOp(PORT, 'offboardingRevokeAccess', 'marketplace', env())).toBe(true);
    expect(callerAllowedForOp(PORT, 'delegationDecision', 'marketplace', env())).toBe(false);
  });

  it('malformed configuration throws naming the flag/key only, never a value', () => {
    const bad = [
      'not-json-SECRETTOKEN',
      '[]',
      'null',
      'true',
      '{"patient-identity.offboardingRevokeAccess":"marketplace"}',
      '{"patient-identity.offboardingRevokeAccess":[""]}',
      '{"patient-identity.offboardingRevokeAccess":["  "]}',
      '{"patient-identity.offboardingRevokeAccess":[42]}',
      '{"patient-identity.offboardingRevokeAccess":["marketplace",null]}',
      '{"patient-identity.notAnOp":["marketplace"]}',
      '{"not-a-port.read":["marketplace"]}',
      '{"patient-identity":["marketplace"]}',
      '{"__proto__.x":["marketplace"]}',
    ];
    for (const raw of bad) {
      let msg = '';
      try { opAllowedCallers(PORT, 'offboardingRevokeAccess', { [OP_ALLOWED_CALLERS_FLAG]: raw }); } catch (e) { msg = (e as Error).message; }
      expect(msg).toContain(OP_ALLOWED_CALLERS_FLAG);
      expect(msg).not.toContain('SECRETTOKEN');
      expect(msg).not.toContain('42');
      // the port server's helper throws too, so the controller can fail closed with 403
      expect(() => callerAllowedForOp(PORT, 'offboardingRevokeAccess', 'marketplace', env({ [OP_ALLOWED_CALLERS_FLAG]: raw }))).toThrow();
    }
    // a valid map with an unknown key is rejected even while asking about a known op
    expect(() => opAllowedCallers(PORT, 'offboardingRevokeAccess', env({ [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: ['marketplace'], [DECISION]: ['provider'], 'pay.nope': ['x'] }) }))).toThrow(/pay\.nope/);
    // the valid map is returned trimmed, and an op without a key is null (not [])
    expect(opAllowedCallers(PORT, 'offboardingRevokeAccess', env({ [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: [' marketplace '] }) }))).toEqual(['marketplace']);
    expect(opAllowedCallers(PORT, 'resolveSubject', env())).toBeNull();
    expect(allowedCallers(env({ SEPARATION_PORT_ALLOWED_CALLERS: ' marketplace , provider ' }))).toEqual(['marketplace', 'provider']);
  });

  it('assertPortCallerPolicy validates the map whenever set and fails closed for a served patient-identity', () => {
    expect(() => assertPortCallerPolicy({})).not.toThrow();
    expect(() => assertPortCallerPolicy({ [OP_ALLOWED_CALLERS_FLAG]: 'not-json-SECRETTOKEN' })).toThrow(OP_ALLOWED_CALLERS_FLAG);
    let msg = '';
    try { assertPortCallerPolicy({ [OP_ALLOWED_CALLERS_FLAG]: 'not-json-SECRETTOKEN' }); } catch (e) { msg = (e as Error).message; }
    expect(msg).not.toContain('SECRETTOKEN');
    // port not served: a valid map alone needs no global list
    expect(() => assertPortCallerPolicy({ [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: ['marketplace'] }) })).not.toThrow();
    expect(() => assertPortCallerPolicy({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'false', [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: ['marketplace'] }) })).not.toThrow();
    // served: global list required
    expect(() => assertPortCallerPolicy({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'true' })).toThrow(/SEPARATION_PORT_ALLOWED_CALLERS/);
    expect(() => assertPortCallerPolicy({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'true', [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: ['marketplace'] }) })).toThrow(/SEPARATION_PORT_ALLOWED_CALLERS/);
    // served: per-op entry required and non-empty
    expect(() => assertPortCallerPolicy({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: BOTH })).toThrow(/patient-identity\.offboardingRevokeAccess/);
    expect(() => assertPortCallerPolicy(env({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'true', [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: [] }) }))).toThrow(/patient-identity\.offboardingRevokeAccess/);
    // served: the two lists must share at least one caller (otherwise the op would be dead)
    expect(() => assertPortCallerPolicy(env({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'true', SEPARATION_PORT_ALLOWED_CALLERS: 'provider' }))).toThrow(/shares no caller/);
    // served and fully scoped passes
    expect(() => assertPortCallerPolicy(env({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'true' }))).not.toThrow();
    expect(() => assertPortCallerPolicy(env({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'TRUE' }))).not.toThrow();
  });

  it('assertPortTransportConfig runs the caller policy check first (the boot gate)', () => {
    expect(assertPortTransportConfig({})).toEqual([]);
    expect(() => assertPortTransportConfig({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'true' })).toThrow(/patient-identity is served but its caller scope is not configured/);
    expect(() => assertPortTransportConfig({ [OP_ALLOWED_CALLERS_FLAG]: 'not-json-SECRETTOKEN' })).toThrow(OP_ALLOWED_CALLERS_FLAG);
    // remote-op startup validation is unchanged after the policy passes
    expect(() => assertPortTransportConfig({ SEPARATION_PORT_NOTIFY_REMOTE: 'true' })).toThrow(/SEPARATION_PEER_SHARED_URL/);
    expect(assertPortTransportConfig(env({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'true' }))).toEqual([]);
  });
});

describe('Q-807 port server: per-op caller scope is enforced fail-closed', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of KEYS) saved[k] = process.env[k]; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  beforeEach(() => {
    process.env.SEPARATION_PORT_SECRET = SECRET;
    process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = 'true';
    delete process.env.SEPARATION_PORT_ALLOWED_CALLERS;
    delete process.env[OP_ALLOWED_CALLERS_FLAG];
  });

  const call = async (op: 'offboardingRevokeAccess' | 'delegationDecision', caller: string, e: Record<string, string | undefined> = env(), opts: { idempotencyKey?: string | null } = {}) => {
    process.env.SEPARATION_PORT_SECRET = SECRET;
    process.env.SEPARATION_PORT_PATIENT_IDENTITY_SERVE = e.SEPARATION_PORT_PATIENT_IDENTITY_SERVE ?? 'true';
    for (const k of ['SEPARATION_PORT_ALLOWED_CALLERS', OP_ALLOWED_CALLERS_FLAG]) { const v = e[k]; if (v === undefined) delete process.env[k]; else process.env[k] = v; }
    const registry = new PortRegistry();
    const revoke = jest.fn(async () => ({ revoked: true }));
    const decision = jest.fn(async () => ({ ok: true }));
    registry.register(PORT as PortName, 'offboardingRevokeAccess', revoke);
    registry.register(PORT as PortName, 'delegationDecision', decision);
    const store = new MemoryPortStateStore(); const claim = jest.spyOn(store, 'claim');
    const ctl = new PortServerController(registry, store);
    const body = JSON.stringify(op === 'offboardingRevokeAccess' ? { transitionId: 'tr-q807', subjectPairs: [], targetIds: [], nowIso: '2026-12-31T00:00:00.000Z' } : { sub: 'sub-q807' });
    const path = `${PORT_PATH_PREFIX}/${PORT}/${op}`;
    const key = opts.idempotencyKey === null ? undefined : (opts.idempotencyKey ?? `q807-${op}-1`);
    const s = signPortRequest({ caller, secret: SECRET, method: 'POST', path, body, idempotencyKey: key });
    let status = 0; let out: unknown;
    const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
    await ctl.handle(PORT, op, { rawBody: Buffer.from(body), headers: Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])), body: JSON.parse(body) }, res);
    return { status, out, revoke, decision, claim, headers: s.headers };
  };

  it('control: marketplace is accepted for revoke and provider for delegationDecision', async () => {
    const a = await call('offboardingRevokeAccess', 'marketplace');
    expect(a.status).toBe(200); expect(a.out).toEqual({ result: { revoked: true } }); expect(a.revoke).toHaveBeenCalledTimes(1);
    const b = await call('delegationDecision', 'provider');
    expect(b.status).toBe(200); expect(b.out).toEqual({ result: { ok: true } }); expect(b.decision).toHaveBeenCalledTimes(1);
  });

  it('a caller allowed for op A (delegationDecision) is 403 CALLER_NOT_ALLOWED on the revoke op and claims no nonce', async () => {
    const decision = await call('delegationDecision', 'provider');
    expect(decision.status).toBe(200);
    const refused = await call('offboardingRevokeAccess', 'provider');
    expect(refused.status).toBe(403); expect(refused.out).toEqual({ code: 'CALLER_NOT_ALLOWED' });
    expect(refused.revoke).not.toHaveBeenCalled(); expect(refused.claim).not.toHaveBeenCalled();
  });

  it('empty or unset global allow-list rejects the revoke op even when the per-op scope is set', async () => {
    for (const global of [undefined, '', '   ']) {
      const r = await call('offboardingRevokeAccess', 'marketplace', env({ SEPARATION_PORT_ALLOWED_CALLERS: global }));
      expect(r.status).toBe(403); expect(r.out).toEqual({ code: 'CALLER_NOT_ALLOWED' }); expect(r.revoke).not.toHaveBeenCalled(); expect(r.claim).not.toHaveBeenCalled();
    }
  });

  it('missing or empty per-op scope rejects the revoke op even with a non-empty global allow-list', async () => {
    for (const raw of [undefined, scope({ [DECISION]: ['marketplace'] }), scope({ [REVOKE]: [] })]) {
      const r = await call('offboardingRevokeAccess', 'marketplace', env({ [OP_ALLOWED_CALLERS_FLAG]: raw }));
      expect(r.status).toBe(403); expect(r.out).toEqual({ code: 'CALLER_NOT_ALLOWED' }); expect(r.revoke).not.toHaveBeenCalled(); expect(r.claim).not.toHaveBeenCalled();
    }
  });

  it('the caller must be on both lists: in scope only or in global only is rejected', async () => {
    const inScopeOnly = await call('offboardingRevokeAccess', 'marketplace', env({ SEPARATION_PORT_ALLOWED_CALLERS: 'provider' }));
    expect(inScopeOnly.status).toBe(403); expect(inScopeOnly.revoke).not.toHaveBeenCalled();
    const inGlobalOnly = await call('offboardingRevokeAccess', 'marketplace', env({ [OP_ALLOWED_CALLERS_FLAG]: scope({ [REVOKE]: ['provider'] }) }));
    expect(inGlobalOnly.status).toBe(403); expect(inGlobalOnly.revoke).not.toHaveBeenCalled();
  });

  it('malformed op map fails closed with 403 CALLER_NOT_ALLOWED for every op and never echoes the value', async () => {
    for (const op of ['offboardingRevokeAccess', 'delegationDecision'] as const) {
      const r = await call(op, 'marketplace', env({ [OP_ALLOWED_CALLERS_FLAG]: 'not-json-SECRETTOKEN' }));
      expect(r.status).toBe(403); expect(r.out).toEqual({ code: 'CALLER_NOT_ALLOWED' });
      expect(JSON.stringify(r.out)).not.toContain('SECRETTOKEN');
      expect(r.revoke).not.toHaveBeenCalled(); expect(r.decision).not.toHaveBeenCalled(); expect(r.claim).not.toHaveBeenCalled();
    }
  });

  it('a per-op entry on a non-scoped op restricts it to the intersection; an empty entry allows nobody; unset keeps the default', async () => {
    const providerOnly = env({ [OP_ALLOWED_CALLERS_FLAG]: scope({ [DECISION]: ['provider'] }) });
    expect((await call('delegationDecision', 'provider', providerOnly)).status).toBe(200);
    const marketplaceRefused = await call('delegationDecision', 'marketplace', providerOnly);
    expect(marketplaceRefused.status).toBe(403); expect(marketplaceRefused.out).toEqual({ code: 'CALLER_NOT_ALLOWED' }); expect(marketplaceRefused.decision).not.toHaveBeenCalled();
    const empty = await call('delegationDecision', 'provider', env({ [OP_ALLOWED_CALLERS_FLAG]: scope({ [DECISION]: [] }) }));
    expect(empty.status).toBe(403); expect(empty.decision).not.toHaveBeenCalled();
    // non-scoped op, no per-op entry, no global list: unchanged default (any holder of the pair secret)
    expect((await call('delegationDecision', 'provider', {})).status).toBe(200);
  });

  it('policy is checked after the signature and before the idempotency-key requirement; an allowed caller still needs the key', async () => {
    // provider revoke without an idempotency key: caller policy refuses first (403, not 400)
    const refused = await call('offboardingRevokeAccess', 'provider', env(), { idempotencyKey: null });
    expect(refused.status).toBe(403); expect(refused.out).toEqual({ code: 'CALLER_NOT_ALLOWED' }); expect(refused.revoke).not.toHaveBeenCalled(); expect(refused.claim).not.toHaveBeenCalled();
    // marketplace revoke without the key: allowed caller reaches the existing mutating-op check (400)
    const missingKey = await call('offboardingRevokeAccess', 'marketplace', env(), { idempotencyKey: null });
    expect(missingKey.status).toBe(400); expect(missingKey.out).toEqual({ code: 'IDEMPOTENCY_KEY_REQUIRED' }); expect(missingKey.revoke).not.toHaveBeenCalled();
    // a tampered signature on a disallowed caller is still 401 (no caller-policy oracle before authentication)
    const registry = new PortRegistry(); registry.register(PORT as PortName, 'offboardingRevokeAccess', jest.fn(async () => ({})));
    const ctl = new PortServerController(registry, new MemoryPortStateStore());
    const body = JSON.stringify({ transitionId: 'tr-q807' });
    const s = signPortRequest({ caller: 'provider', secret: SECRET, method: 'POST', path: `${PORT_PATH_PREFIX}/${PORT}/offboardingRevokeAccess`, body, idempotencyKey: 'q807-k' });
    const h = Object.fromEntries(Object.entries(s.headers).map(([k, v]) => [k.toLowerCase(), v])) as Record<string, string>;
    const sigKey = KIORLY_HEADERS.signature.toLowerCase();
    h[sigKey] = (h[sigKey][0] === 'A' ? 'B' : 'A') + h[sigKey].slice(1);
    let status = 0; let out: unknown;
    const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
    await ctl.handle(PORT, 'offboardingRevokeAccess', { rawBody: Buffer.from(body), headers: h, body: JSON.parse(body) }, res);
    expect(status).toBe(401); expect(out).toEqual({ code: 'BAD_SIGNATURE' });
  });

  it('a non-served port still answers 404 PORT_NOT_SERVED before the caller policy', async () => {
    const r = await call('offboardingRevokeAccess', 'marketplace', env({ SEPARATION_PORT_PATIENT_IDENTITY_SERVE: 'false' }));
    expect(r.status).toBe(404); expect(r.out).toEqual({ code: 'PORT_NOT_SERVED' }); expect(r.revoke).not.toHaveBeenCalled(); expect(r.claim).not.toHaveBeenCalled();
  });

  it('uses the same idempotency header name as the port server', () => {
    expect(IDEMPOTENCY_HEADER).toBe('idempotency-key');
  });
});
