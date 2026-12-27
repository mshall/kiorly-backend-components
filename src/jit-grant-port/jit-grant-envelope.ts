import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { canonicalJson } from '../canonical-json/canonical-json';
import { PortError } from '../service-ports/port-contract';
import { isElevatableRole } from '../auth/break-glass';
import { grantAppliesTo } from '../auth/control-center-jit';
import {
  JIT_GRANT_ENVELOPE_CLOCK_SKEW_MS, JIT_GRANT_ENVELOPE_DEFAULT_TTL_MS, JIT_GRANT_ENVELOPE_MAX_TTL_MS, JIT_GRANT_ERROR, JIT_GRANT_OP, JIT_GRANT_PORT_NAME, MAX_JIT_READER_GRANTS,
  assertActiveJitGrantsQuery, type CanonicalJitGrantScope, type JitReaderGrant, type SignedJitGrantsResult,
} from '../common/ports/jit-grant-port';

/**
 * Signed response envelope of the `jit-grant-owner` port (A0G-06 P1a, G1 design section 5). INTERNAL until P1b: nothing imports this file. Pure (no Nest, no Prisma, no transport, no clock of its own).
 *
 * `HttpPortTransport` signs REQUESTS but does not verify RESPONSES, so an answer that can grant elevation carries its own HMAC inside the op result. The verifier is strict and total: ANY deviation rejects the WHOLE
 * answer with a typed 503 and never returns a partial or default list. The reader therefore never turns a failure into a grant; the consumer adds zero roles when it rejects.
 */

/** Typed 503 of the reader. `message` is a fixed static string (a peer message, a signature or a secret never reaches it or a log line). */
export class JitGrantPortError extends PortError {
  constructor(code: typeof JIT_GRANT_ERROR.UNAVAILABLE | typeof JIT_GRANT_ERROR.ENVELOPE_INVALID, /** closed vocabulary only: a validator step name or a transport error code of the form `[A-Z_]{1,40}`; never peer text */ readonly reason?: string) {
    super(503, code, code === JIT_GRANT_ERROR.UNAVAILABLE ? 'jit-grant-owner is unavailable' : 'jit-grant-owner answer refused');
  }
}
const invalid = (reason: string) => new JitGrantPortError(JIT_GRANT_ERROR.ENVELOPE_INVALID, reason);

const sha256Hex = (s: string) => createHash('sha256').update(s, 'utf8').digest('hex');
const hmacHex = (secret: string, s: string) => createHmac('sha256', secret).update(s, 'utf8').digest('hex');

/** lowercase hex sha256 of `canonicalJson({ sub, scope: canonicalScope })` (what the answer is bound to) */
export const jitGrantReqBodySha256 = (sub: string, scope: CanonicalJitGrantScope): string => sha256Hex(canonicalJson({ sub, scope }));

const signedPart = (meta: unknown, result: unknown) => canonicalJson({ meta, result });

/**
 * Owner side: signs an answer for exactly this `(sub, scope)`. `secret` is the CURRENT pair secret (`portSecrets(env)[0]`). `ttlMs` defaults to 15 000 and may never exceed 30 000. The grants are not validated
 * here (the owner validates every row with `elevatingRolesOf` and `grantAppliesTo` before it signs); the verifier re-checks everything.
 */
export function signJitGrantsResult(i: { sub: string; scope: unknown; grants: JitReaderGrant[]; secret: string; nowMs: number; ttlMs?: number }): SignedJitGrantsResult {
  const q = assertActiveJitGrantsQuery({ sub: i.sub, scope: i.scope });
  const ttl = i.ttlMs ?? JIT_GRANT_ENVELOPE_DEFAULT_TTL_MS;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > JIT_GRANT_ENVELOPE_MAX_TTL_MS) throw new RangeError(`ttlMs must be in (0, ${JIT_GRANT_ENVELOPE_MAX_TTL_MS}]`);
  if (typeof i.secret !== 'string' || i.secret.length < 32) throw new RangeError('secret must be at least 32 characters');
  const meta = {
    v: 1 as const, port: JIT_GRANT_PORT_NAME, op: JIT_GRANT_OP, reqBodySha256: jitGrantReqBodySha256(q.sub, q.scope),
    issuedAt: new Date(i.nowMs).toISOString(), expiresAt: new Date(i.nowMs + ttl).toISOString(),
  };
  const result = { grants: i.grants };
  return { meta, result, sig: hmacHex(i.secret, signedPart(meta, result)) };
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (o: Record<string, unknown>, keys: readonly string[]) => { const k = Object.keys(o); return k.length === keys.length && keys.every((x) => Object.prototype.hasOwnProperty.call(o, x)); };
const boundedStr = (v: unknown, min: number, max: number): v is string => typeof v === 'string' && v.length >= min && v.length <= max;
const nullableStr = (v: unknown, max: number): v is string | null => v === null || boundedStr(v, 1, max);
/** canonical ISO form only (`Date#toISOString`), so string and Date parsing tricks fail; returns epoch ms or undefined */
const isoMs = (v: unknown): number | undefined => { if (typeof v !== 'string') return undefined; const ms = Date.parse(v); return Number.isFinite(ms) && new Date(ms).toISOString() === v ? ms : undefined; };

const META_KEYS = ['v', 'port', 'op', 'reqBodySha256', 'issuedAt', 'expiresAt'] as const;
const GRANT_KEYS = ['id', 'roles', 'grantedBy', 'expiresAt', 'scopeProduct', 'scopeMarket', 'scopeVertical', 'scopeOrgId'] as const;

/**
 * Client side: verifies one answer against the client's OWN request. Strict order, any failure throws `JitGrantPortError(503, JIT_ENVELOPE_INVALID)`:
 * exact key sets, signature under any of `secrets` (current plus previous), `v`/`port`/`op`, `reqBodySha256` of this `(sub, scope)`, time window (TTL ceiling 30 s, skew 5 s, not expired), then every grant row
 * (shape, elevatable roles, `grantedBy !== sub`, not expired, scope applies, no duplicate id). Returns the grants only when ALL of it holds. A verified `grants: []` returns `[]` (the owner confirmed no elevation).
 */
export function verifyJitGrantsResult(i: { raw: unknown; sub: string; scope: unknown; secrets: readonly string[]; nowMs: number }): JitReaderGrant[] {
  let q: { sub: string; scope: CanonicalJitGrantScope };
  try { q = assertActiveJitGrantsQuery({ sub: i.sub, scope: i.scope }); } catch { throw invalid('bad_query'); }
  const raw = i.raw;
  // 1. exact shape
  if (!isObj(raw) || !exactKeys(raw, ['meta', 'result', 'sig'])) throw invalid('shape');
  const { meta, result, sig } = raw;
  if (!isObj(meta) || !exactKeys(meta, META_KEYS)) throw invalid('meta_shape');
  if (!isObj(result) || !exactKeys(result, ['grants'])) throw invalid('result_shape');
  // 2. signature (lowercase hex, constant time, every secret evaluated so timing does not reveal which one matched)
  if (typeof sig !== 'string' || !/^[0-9a-f]{64}$/.test(sig)) throw invalid('sig_format');
  let signed: string;
  try { signed = signedPart(meta, result); } catch { throw invalid('not_canonical'); }
  const got = Buffer.from(sig, 'hex');
  let verified = false;
  for (const s of i.secrets) {
    if (typeof s !== 'string' || s.length < 32) continue;
    const want = Buffer.from(hmacHex(s, signed), 'hex');
    if (want.length === got.length && timingSafeEqual(want, got)) verified = true;
  }
  if (!verified) throw invalid('bad_signature');
  // 3. fixed fields
  if (meta.v !== 1 || meta.port !== JIT_GRANT_PORT_NAME || meta.op !== JIT_GRANT_OP) throw invalid('meta_fixed');
  // 4. bound to THIS request
  if (meta.reqBodySha256 !== jitGrantReqBodySha256(q.sub, q.scope)) throw invalid('request_mismatch');
  // 5. time window (`nowMs` read once by the caller)
  const issued = isoMs(meta.issuedAt); const expires = isoMs(meta.expiresAt);
  if (issued === undefined || expires === undefined) throw invalid('time_format');
  if (expires <= issued || expires - issued > JIT_GRANT_ENVELOPE_MAX_TTL_MS) throw invalid('ttl');
  if (issued > i.nowMs + JIT_GRANT_ENVELOPE_CLOCK_SKEW_MS) throw invalid('skew');
  if (!(i.nowMs < expires)) throw invalid('expired');
  // 6. rows
  const grants = result.grants;
  if (!Array.isArray(grants) || grants.length > MAX_JIT_READER_GRANTS) throw invalid('grants_shape');
  const seen = new Set<string>();
  const out: JitReaderGrant[] = [];
  for (const g of grants) {
    if (!isObj(g) || !exactKeys(g, GRANT_KEYS)) throw invalid('grant_shape');
    if (!boundedStr(g.id, 1, 64) || seen.has(g.id)) throw invalid('grant_id');
    seen.add(g.id);
    const roles = g.roles;
    if (!Array.isArray(roles) || roles.length < 1 || roles.length > 8 || new Set(roles).size !== roles.length || !roles.every((r) => typeof r === 'string' && isElevatableRole(r))) throw invalid('grant_roles');
    if (!boundedStr(g.grantedBy, 1, 128) || g.grantedBy === q.sub) throw invalid('grant_grantedBy');
    const gExp = isoMs(g.expiresAt);
    if (gExp === undefined || !(gExp > i.nowMs)) throw invalid('grant_expired');
    if (!nullableStr(g.scopeProduct, 32) || !nullableStr(g.scopeMarket, 16) || !nullableStr(g.scopeVertical, 64) || !nullableStr(g.scopeOrgId, 128)) throw invalid('grant_scope_shape');
    const row: JitReaderGrant = { id: g.id, roles: [...roles] as string[], grantedBy: g.grantedBy, expiresAt: g.expiresAt as string, scopeProduct: g.scopeProduct, scopeMarket: g.scopeMarket, scopeVertical: g.scopeVertical, scopeOrgId: g.scopeOrgId };
    if (!grantAppliesTo(row, q.scope)) throw invalid('grant_scope');
    out.push(row);
  }
  return out;
}

/**
 * Fail-closed wrapper for a reader implementation (P1b uses it around the transport call): runs `fetchRaw`, verifies the answer and returns the grants, or REJECTS with a typed 503. Any throw of `fetchRaw`
 * (timeout, breaker open, 404 `PORT_NOT_SERVED`, 401, 409, malformed body, anything) becomes `JitGrantPortError(JIT_GRANT_UNAVAILABLE)`; a bad answer becomes `JIT_ENVELOPE_INVALID`. There is no fallback value and no cache.
 */
export async function readJitGrantsFailClosed(i: { sub: string; scope: unknown; secrets: readonly string[]; now: () => number; fetchRaw: () => Promise<unknown> }): Promise<JitReaderGrant[]> {
  try { assertActiveJitGrantsQuery({ sub: i.sub, scope: i.scope }); } catch { throw invalid('bad_query'); }
  let raw: unknown;
  try { raw = await i.fetchRaw(); } catch (e) { throw new JitGrantPortError(JIT_GRANT_ERROR.UNAVAILABLE, e instanceof PortError && /^[A-Z0-9_]{1,40}$/.test(e.code) ? e.code : 'UNKNOWN'); }
  try { return verifyJitGrantsResult({ raw, sub: i.sub, scope: i.scope, secrets: i.secrets, nowMs: i.now() }); } catch (e) {
    if (e instanceof JitGrantPortError) throw e;
    throw invalid('unexpected');
  }
}
