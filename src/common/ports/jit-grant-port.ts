/**
 * JitGrantReader port contract (A0G-06 P1a, design `AH_C2_G1_JIT_GRANT_PORT_DESIGN_2026-12-27` section 3 and `ADMIN_A0G06_JIT_GRANT_OWNER_PORT_DESIGN_2026-12-27`). INTERNAL until P1b: nothing imports this file, no module,
 * no guard and no consumer uses it, so runtime behaviour is unchanged.
 *
 * The port answers ONE read-only question: which just-in-time (JIT) elevation grants does workforce subject `sub` hold right now in request scope `scope`. It returns grants AS DATA; the guard in the consumer keeps deciding
 * (elevation, privileged-session checks and audit stay there). Every failure of the lookup yields NO grant: the reader rejects (typed 503, see `jit-grant-port/jit-grant-envelope.ts`) and the caller adds zero roles.
 *
 * Pure leaf (no Nest, no Prisma, no imports, no import from `src/auth`), the same layering as `pay-owner-port.ts`, so `service-ports`, `auth` and `jit-grant-port` can all depend on it without a cycle.
 */
export const JIT_GRANT_PORT_NAME = 'jit-grant-owner' as const;
export const JIT_GRANT_OP = 'activeGrantsFor' as const;
/** the most grants one answer may carry; anything longer is refused whole */
export const MAX_JIT_READER_GRANTS = 20 as const;
/** ceiling of `expiresAt - issuedAt` of a signed answer; there is NO client cache above this */
export const JIT_GRANT_ENVELOPE_MAX_TTL_MS = 30_000 as const;
/** default lifetime of a signed answer */
export const JIT_GRANT_ENVELOPE_DEFAULT_TTL_MS = 15_000 as const;
export const JIT_GRANT_ENVELOPE_CLOCK_SKEW_MS = 5_000 as const;
/** injection token of the reader (same pattern as `PAY_OWNER_PORT`); P1b binds it */
export const JIT_GRANT_READER = Symbol('JIT_GRANT_READER');

/** Structurally identical to `JitRequestContext` of `auth/control-center-jit` (pinned by a bidirectional type test). */
export interface JitGrantScope {
  market?: string | null;
  workspace?: 'global' | 'marketplace' | 'business' | null;
  vertical?: string | null;
  orgId?: string | null;
}
/** The one canonical shape: all four keys always present. Both sides hash and evaluate THIS object. */
export interface CanonicalJitGrantScope {
  market: string | null;
  workspace: 'global' | 'marketplace' | 'business' | null;
  vertical: string | null;
  orgId: string | null;
}
export interface ActiveJitGrantsQuery { sub: string; scope: JitGrantScope }

/** One grant as it crosses the wire. No justification text, no approver notes, no request metadata. */
export interface JitReaderGrant {
  id: string;
  /** unique, non-empty, each an elevatable role; validated by the owner on THIS row and re-checked by the reader */
  roles: string[];
  /** non-empty and never equal to `sub` (a self-granted elevation is refused on both sides) */
  grantedBy: string;
  /** ISO-8601 UTC (`Date#toISOString` form), strictly in the future */
  expiresAt: string;
  scopeProduct: string | null;
  scopeMarket: string | null;
  scopeVertical: string | null;
  scopeOrgId: string | null;
}

export interface JitReaderGrantsMeta {
  v: 1;
  port: typeof JIT_GRANT_PORT_NAME;
  op: typeof JIT_GRANT_OP;
  /** lowercase hex sha256 of `canonicalJson({ sub, scope: canonicalScope })`: binds the answer to the exact subject and scope */
  reqBodySha256: string;
  issuedAt: string;
  /** `0 < expiresAt - issuedAt <= JIT_GRANT_ENVELOPE_MAX_TTL_MS` */
  expiresAt: string;
}
/** What the owner's op handler returns (it travels inside the port server's `{ result }`). `sig` is lowercase hex HMAC-SHA256 over `canonicalJson({ meta, result })`. */
export interface SignedJitGrantsResult {
  meta: JitReaderGrantsMeta;
  result: { grants: JitReaderGrant[] };
  sig: string;
}

/** The one interface. READ ONLY: there is no write operation on this port and there never will be one (writes are commands to the owner, not this port). */
export interface JitGrantReader {
  /** Resolves the active, scope-applicable, use-time-valid elevating grants of `sub`; REJECTS (typed 503) on any lookup, transport or integrity failure. Never resolves a default or a stale list on failure. */
  activeGrantsFor(sub: string, scope: JitGrantScope): Promise<readonly JitReaderGrant[]>;
}

export const JIT_GRANT_ERROR = { BAD_INPUT: 'JIT_GRANT_BAD_INPUT', UNAVAILABLE: 'JIT_GRANT_UNAVAILABLE', ENVELOPE_INVALID: 'JIT_ENVELOPE_INVALID' } as const;

/** A contract refusal of the leaf (bad input). Converted to `PortError(400, JIT_GRANT_BAD_INPUT)` by the handlers; the leaf stays free of imports. */
export class JitGrantContractError extends Error {
  readonly status = 400 as const;
  readonly code = JIT_GRANT_ERROR.BAD_INPUT;
  constructor(message: string) { super(message); }
}
const bad = (m: string) => new JitGrantContractError(m);

const SUB = /^[A-Za-z0-9._:-]{1,128}$/;
const WORKSPACES = ['global', 'marketplace', 'business'] as const;
const isPlainObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const optString = (o: Record<string, unknown>, k: string, max: number): string | null => {
  const v = o[k];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string' || v.length < 1 || v.length > max) throw bad(`scope.${k} must be a string of 1 to ${max} characters or null`);
  return v;
};

/**
 * Canonical scope (used identically by the caller before hashing and by the owner after validation): unknown keys are dropped, an absent or `undefined` scope is `{}`, and all four keys are always present
 * (`null` when unset). `grantAppliesTo` treats `null` exactly like an absent key, so evaluating the canonical form is equivalent to evaluating the input.
 */
export function canonicalJitScope(scope: unknown): CanonicalJitGrantScope {
  if (scope === undefined || scope === null) return { market: null, workspace: null, vertical: null, orgId: null };
  if (!isPlainObject(scope)) throw bad('scope must be an object');
  const w = scope.workspace;
  if (w !== undefined && w !== null && !(typeof w === 'string' && (WORKSPACES as readonly string[]).includes(w))) throw bad('scope.workspace must be global, marketplace, business or null');
  return {
    market: optString(scope, 'market', 16),
    workspace: (w ?? null) as CanonicalJitGrantScope['workspace'],
    vertical: optString(scope, 'vertical', 64),
    orgId: optString(scope, 'orgId', 128),
  };
}

/** Validates a query BEFORE anything is read or sent (caller AND owner run it). Throws `JitGrantContractError`. Returns the canonical query. */
export function assertActiveJitGrantsQuery(input: unknown): { sub: string; scope: CanonicalJitGrantScope } {
  if (!isPlainObject(input)) throw bad('the query must be an object');
  const sub = input.sub;
  if (typeof sub !== 'string' || !SUB.test(sub)) throw bad('sub is malformed');
  return { sub, scope: canonicalJitScope(input.scope) };
}
