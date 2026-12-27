/** A0G-06 P1a: signed response envelope of `jit-grant-owner`. Every failure yields a typed 503 and NO grant; the forgery matrix below is the mutant-kill set (each case fails if its check is dropped). Synthetic ids and secrets only. */
import { randomBytes } from 'node:crypto';
import { canonicalJson } from '../canonical-json/canonical-json';
import {
  JitGrantPortError, jitGrantReqBodySha256, readJitGrantsFailClosed, signJitGrantsResult, verifyJitGrantsResult,
} from './jit-grant-envelope';
import { assertActiveJitGrantsQuery, type JitReaderGrant, type SignedJitGrantsResult } from '../common/ports/jit-grant-port';
import { PortError, PortUnavailableError } from '../service-ports/port-contract';
import { createHmac } from 'node:crypto';

const S1 = randomBytes(24).toString('hex'); const S2 = randomBytes(24).toString('hex'); const OTHER = randomBytes(24).toString('hex');
const NOW = Date.UTC(2026, 11, 27, 12, 0, 0);
const SUB = 'staff:alice'; const SCOPE = { market: 'EG', workspace: 'business' as const };
const grant = (o: Partial<JitReaderGrant> = {}): JitReaderGrant => ({ id: 'g1', roles: ['business_super_admin'], grantedBy: 'staff:owner', expiresAt: new Date(NOW + 600_000).toISOString(), scopeProduct: null, scopeMarket: null, scopeVertical: null, scopeOrgId: null, ...o });
const sign = (grants: JitReaderGrant[] = [grant()], o: { secret?: string; nowMs?: number; ttlMs?: number; sub?: string; scope?: unknown } = {}) =>
  signJitGrantsResult({ sub: o.sub ?? SUB, scope: o.scope ?? SCOPE, grants, secret: o.secret ?? S1, nowMs: o.nowMs ?? NOW, ttlMs: o.ttlMs });
/** re-sign arbitrary (meta, result) with a secret, to build a validly signed but semantically bad answer */
const resign = (e: any, secret = S1): SignedJitGrantsResult => ({ ...e, sig: createHmac('sha256', secret).update(canonicalJson({ meta: e.meta, result: e.result }), 'utf8').digest('hex') });
const verify = (raw: unknown, o: { secrets?: string[]; nowMs?: number; sub?: string; scope?: unknown } = {}) => verifyJitGrantsResult({ raw, sub: o.sub ?? SUB, scope: o.scope ?? SCOPE, secrets: o.secrets ?? [S1], nowMs: o.nowMs ?? NOW });
const why = (f: () => unknown) => { try { f(); return 'OK'; } catch (e) { return e instanceof JitGrantPortError ? `${e.status} ${e.code} ${e.reason}` : `?${(e as Error).message}`; } };
const clone = <T>(v: T): any => JSON.parse(JSON.stringify(v));

describe('jit-grant envelope: accept path', () => {
  it('a fresh, correctly signed, bound answer verifies and returns the grants', () => {
    const out = verify(sign()); expect(out).toHaveLength(1); expect(out[0]).toMatchObject({ id: 'g1', roles: ['business_super_admin'] });
  });
  it('a verified empty answer returns [] (owner confirmed no elevation), distinct from a failure', () => { expect(verify(sign([]))).toEqual([]); });
  it('survives JSON wire round trip', () => { expect(verify(clone(sign()))).toHaveLength(1); });
  it('rotation: verifies under the previous secret as well, rejects an unknown one', () => {
    expect(verify(sign([grant()], { secret: S2 }), { secrets: [S1, S2] })).toHaveLength(1);
    expect(why(() => verify(sign([grant()], { secret: OTHER }), { secrets: [S1, S2] }))).toBe('503 JIT_ENVELOPE_INVALID bad_signature');
  });
  it('a grant scoped to this market/workspace applies; an unscoped (pre-PAM) grant applies', () => {
    expect(verify(sign([grant({ scopeMarket: 'EG', scopeProduct: 'business' })]))).toHaveLength(1);
  });
  it('request binding is stable: same canonical request, same hash; differs per sub and per scope', () => {
    const q = assertActiveJitGrantsQuery({ sub: SUB, scope: SCOPE });
    expect(jitGrantReqBodySha256(q.sub, q.scope)).toBe(jitGrantReqBodySha256(SUB, assertActiveJitGrantsQuery({ sub: SUB, scope: { ...SCOPE, ignored: 1 } }).scope));
    expect(jitGrantReqBodySha256('staff:bob', q.scope)).not.toBe(jitGrantReqBodySha256(q.sub, q.scope));
    expect(jitGrantReqBodySha256(q.sub, { ...q.scope, market: 'SA' })).not.toBe(jitGrantReqBodySha256(q.sub, q.scope));
  });
});

describe('jit-grant envelope: forgery and staleness matrix (each yields 503, no grant)', () => {
  const E = '503 JIT_ENVELOPE_INVALID';
  it('wrong signature / tampered grants / tampered meta / tampered sig', () => {
    expect(why(() => verify(sign([grant()], { secret: OTHER })))).toBe(`${E} bad_signature`);
    const t = clone(sign()); t.result.grants[0].roles = ['marketplace_super_admin']; expect(why(() => verify(t))).toBe(`${E} bad_signature`);
    const m = clone(sign()); m.meta.expiresAt = new Date(NOW + 29_000).toISOString(); expect(why(() => verify(m))).toBe(`${E} bad_signature`);
    const s = clone(sign()); s.sig = (s.sig[0] === 'a' ? 'b' : 'a') + s.sig.slice(1); expect(why(() => verify(s))).toBe(`${E} bad_signature`);
  });
  it('sig format: uppercase, short, non-string, missing', () => {
    const u = clone(sign()); u.sig = u.sig.toUpperCase(); expect(why(() => verify(u))).toBe(`${E} sig_format`);
    const sh = clone(sign()); sh.sig = sh.sig.slice(2); expect(why(() => verify(sh))).toBe(`${E} sig_format`);
    const n = clone(sign()); n.sig = 5; expect(why(() => verify(n))).toBe(`${E} sig_format`);
    const x = clone(sign()); delete x.sig; expect(why(() => verify(x))).toBe(`${E} shape`);
  });
  it('no secret configured or short secrets only: nothing verifies', () => {
    expect(why(() => verify(sign(), { secrets: [] }))).toBe(`${E} bad_signature`);
    expect(why(() => verify(sign(), { secrets: ['short'] }))).toBe(`${E} bad_signature`);
  });
  it('shape: extra top-level key, extra meta key, extra result key, extra grant key, non-object, array, null', () => {
    const a = clone(sign()); a.extra = 1; expect(why(() => verify(a))).toBe(`${E} shape`);
    const b = clone(sign()); b.meta.extra = 1; expect(why(() => verify(b))).toBe(`${E} meta_shape`);
    const c = clone(sign()); c.result.extra = 1; expect(why(() => verify(c))).toBe(`${E} result_shape`);
    const d = resign((() => { const e = clone(sign()); e.result.grants[0].justification = 'free text'; return e; })()); expect(why(() => verify(d))).toBe(`${E} grant_shape`);
    for (const bad of [null, undefined, 'x', 5, [], { grants: [] }]) expect(why(() => verify(bad))).toBe(`${E} shape`);
  });
  it('meta fixed fields: wrong v, port, op (validly signed)', () => {
    for (const [k, v] of [['v', 2], ['port', 'pay-owner'], ['op', 'otherOp']] as const) { const e = clone(sign()); e.meta[k] = v; expect(why(() => verify(resign(e)))).toBe(`${E} meta_fixed`); }
  });
  it('bound to the request: a validly signed answer for another subject or another scope is refused', () => {
    expect(why(() => verify(sign([grant()], { sub: 'staff:bob' })))).toBe(`${E} request_mismatch`);
    expect(why(() => verify(sign([grant()], { scope: { market: 'SA', workspace: 'business' } })))).toBe(`${E} request_mismatch`);
    expect(why(() => verify(sign(), { sub: 'staff:bob' }))).toBe(`${E} request_mismatch`);
  });
  it('time: expired envelope, TTL above the ceiling, zero or negative TTL, future-dated beyond skew, non-canonical time strings', () => {
    expect(why(() => verify(sign(), { nowMs: NOW + 15_000 }))).toBe(`${E} expired`);
    expect(why(() => verify(sign(), { nowMs: NOW + 14_999 }))).toBe('OK');
    const long = clone(sign()); long.meta.expiresAt = new Date(NOW + 30_001).toISOString(); expect(why(() => verify(resign(long)))).toBe(`${E} ttl`);
    const edge = clone(sign()); edge.meta.expiresAt = new Date(NOW + 30_000).toISOString(); expect(why(() => verify(resign(edge)))).toBe('OK');
    const zero = clone(sign()); zero.meta.expiresAt = zero.meta.issuedAt; expect(why(() => verify(resign(zero)))).toBe(`${E} ttl`);
    expect(why(() => verify(sign([grant()], { nowMs: NOW + 5_001 })))).toBe(`${E} skew`);
    expect(why(() => verify(sign([grant()], { nowMs: NOW + 5_000 })))).toBe('OK');
    const fmt = clone(sign()); fmt.meta.issuedAt = '2026-12-27 12:00:00'; expect(why(() => verify(resign(fmt)))).toBe(`${E} time_format`);
    const fmt2 = clone(sign()); fmt2.meta.expiresAt = 1; expect(why(() => verify(resign(fmt2)))).toBe(`${E} time_format`);
  });
  it('signing refuses a TTL above the ceiling and a short secret', () => {
    expect(() => sign([grant()], { ttlMs: 30_001 })).toThrow(RangeError); expect(() => sign([grant()], { ttlMs: 0 })).toThrow(RangeError); expect(() => sign([grant()], { secret: 'short' })).toThrow(RangeError);
  });
  it('rows: more than 20, duplicate id, empty roles, non-elevatable roles, duplicate roles, too many roles', () => {
    expect(why(() => verify(sign(Array.from({ length: 21 }, (_, i) => grant({ id: `g${i}` })))))).toBe(`${E} grants_shape`);
    expect(verify(sign(Array.from({ length: 20 }, (_, i) => grant({ id: `g${i}` }))))).toHaveLength(20);
    expect(why(() => verify(sign([grant({ id: 'x' }), grant({ id: 'x' })])))).toBe(`${E} grant_id`);
    expect(why(() => verify(sign([grant({ roles: [] })])))).toBe(`${E} grant_roles`);
    for (const r of ['platform_owner', 'super_admin', 'patient', 'clinician', 'ops_admin', 'made_up']) expect(why(() => verify(sign([grant({ roles: [r] })])))).toBe(`${E} grant_roles`);
    expect(why(() => verify(sign([grant({ roles: ['business_super_admin', 'business_super_admin'] })])))).toBe(`${E} grant_roles`);
    expect(why(() => verify(sign([grant({ roles: ['business_super_admin', 'platform_owner'] })])))).toBe(`${E} grant_roles`);
    expect(why(() => verify(sign([grant({ roles: 'business_super_admin' as never })])))).toBe(`${E} grant_roles`);
  });
  it('rows: self-granted, empty grantedBy, expired row (boundary), non-canonical row time, whole answer refused for one bad row', () => {
    expect(why(() => verify(sign([grant({ grantedBy: SUB })])))).toBe(`${E} grant_grantedBy`);
    expect(why(() => verify(sign([grant({ grantedBy: '' })])))).toBe(`${E} grant_grantedBy`);
    expect(why(() => verify(sign([grant({ expiresAt: new Date(NOW).toISOString() })])))).toBe(`${E} grant_expired`);
    expect(why(() => verify(sign([grant({ expiresAt: new Date(NOW - 1000).toISOString() })])))).toBe(`${E} grant_expired`);
    expect(why(() => verify(sign([grant({ expiresAt: new Date(NOW + 1000).toISOString().replace('Z', '+00:00') })])))).toBe(`${E} grant_expired`);
    expect(why(() => verify(sign([grant({ id: 'good' }), grant({ id: 'bad', expiresAt: new Date(NOW - 1).toISOString() })])))).toBe(`${E} grant_expired`);
  });
  it('rows: scope not applying to this request, and bad scope field shapes', () => {
    expect(why(() => verify(sign([grant({ scopeMarket: 'SA' })])))).toBe(`${E} grant_scope`);
    expect(why(() => verify(sign([grant({ scopeProduct: 'marketplace' })])))).toBe(`${E} grant_scope`);
    expect(why(() => verify(sign([grant({ scopeVertical: 'dental' })])))).toBe(`${E} grant_scope`);
    expect(why(() => verify(sign([grant({ scopeOrgId: 'org1' })])))).toBe(`${E} grant_scope`);
    expect(verify(sign([grant({ scopeOrgId: 'org1' })], { scope: { ...SCOPE, orgId: 'org1' } }), { scope: { ...SCOPE, orgId: 'org1' } })).toHaveLength(1);
    expect(why(() => verify(sign([grant({ scopeMarket: 5 as never })])))).toBe(`${E} grant_scope_shape`);
    expect(why(() => verify(sign([grant({ scopeOrgId: 'o'.repeat(129) })])))).toBe(`${E} grant_scope_shape`);
    expect(why(() => verify(sign([grant({ scopeMarket: '' })])))).toBe(`${E} grant_scope_shape`);
  });
  it('bad query on the client side is refused before any answer is trusted', () => {
    expect(why(() => verify(sign(), { sub: 'bad sub' }))).toBe(`${E} bad_query`);
  });
});

describe('readJitGrantsFailClosed: any failure is a typed 503 and never a grant', () => {
  const run = (fetchRaw: () => Promise<unknown>, over: Partial<{ sub: string; scope: unknown; secrets: string[] }> = {}) =>
    readJitGrantsFailClosed({ sub: SUB, scope: SCOPE, secrets: [S1], now: () => NOW, fetchRaw, ...over }).then((g) => `OK ${g.length}`, (e) => (e instanceof JitGrantPortError ? `${e.status} ${e.code} ${e.reason}` : `?${(e as Error).message}`));
  it('verified answer returns grants; verified empty returns []', async () => { expect(await run(async () => sign())).toBe('OK 1'); expect(await run(async () => sign([]))).toBe('OK 0'); });
  it.each([
    ['timeout', new PortUnavailableError('PORT_TIMEOUT')], ['network', new PortUnavailableError('PORT_NETWORK')], ['5xx', new PortUnavailableError('PORT_5XX')], ['breaker open', new PortUnavailableError('PORT_CIRCUIT_OPEN')],
    ['not configured', new PortUnavailableError('PORT_NOT_CONFIGURED')], ['404 not served', new PortError(404, 'PORT_NOT_SERVED')], ['401', new PortError(401, 'BAD_SIGNATURE')], ['409 replay', new PortError(409, 'REPLAYED')],
    ['403', new PortError(403, 'CALLER_NOT_ALLOWED')], ['501', new PortError(501, 'PORT_OP_NOT_WIRED')],
  ])('transport failure %s -> 503 JIT_GRANT_UNAVAILABLE', async (_n, err) => {
    const r = await run(async () => { throw err; }); expect(r.startsWith('503 JIT_GRANT_UNAVAILABLE ')).toBe(true); expect(r).toContain((err as PortError).code);
  });
  it('a non-PortError throw, a peer code with odd characters and a thrown string are all UNAVAILABLE with no peer text', async () => {
    expect(await run(async () => { throw new Error('secret=abc'); })).toBe('503 JIT_GRANT_UNAVAILABLE UNKNOWN');
    expect(await run(async () => { throw new PortError(500, 'x'.repeat(200) + ' <script>'); })).toBe('503 JIT_GRANT_UNAVAILABLE UNKNOWN');
    expect(await run(async () => { throw 'boom'; })).toBe('503 JIT_GRANT_UNAVAILABLE UNKNOWN');
  });
  it('malformed, missing and stale answers -> 503 JIT_ENVELOPE_INVALID', async () => {
    for (const raw of [undefined, null, 'x', {}, { result: { grants: [] } }, clone(sign([grant()], { secret: OTHER }))]) expect((await run(async () => raw)).startsWith('503 JIT_ENVELOPE_INVALID ')).toBe(true);
    expect(await run(async () => sign([grant()], { nowMs: NOW - 60_000 }))).toBe('503 JIT_ENVELOPE_INVALID expired');
  });
  it('a bad query never reaches the transport', async () => {
    let called = 0; const r = await run(async () => { called++; return sign(); }, { sub: '' }); expect(r).toBe('503 JIT_ENVELOPE_INVALID bad_query'); expect(called).toBe(0);
  });
  it('the error carries a fixed message (no peer text, signature or secret)', async () => {
    const e = await readJitGrantsFailClosed({ sub: SUB, scope: SCOPE, secrets: [S1], now: () => NOW, fetchRaw: async () => { throw new PortError(500, 'PORT_5XX', `leak ${S1}`); } }).catch((x) => x);
    expect(e).toBeInstanceOf(PortError); expect(e.status).toBe(503); expect(JSON.stringify([e.message, e.reason, e.extra])).not.toContain(S1);
  });
  it('no cache: two calls make two fetches, and a failure after a success is not served from the earlier answer', async () => {
    let n = 0; const f = async () => { n++; if (n === 2) throw new PortUnavailableError('PORT_TIMEOUT'); return sign(); };
    expect(await run(f)).toBe('OK 1'); expect((await run(f)).startsWith('503 JIT_GRANT_UNAVAILABLE')).toBe(true); expect(n).toBe(2);
  });
});
