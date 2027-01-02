/**
 * Service ports (Docs/SERVICE_SEPARATION_DESIGN.md section 5, stage 4). A port is a typed set of operations owned by the callee zone. The caller sees one
 * interface; behind it sits either the IN-PROCESS adapter (default: the callee's handler is called directly) or the HTTP adapter (HMAC-signed call to the
 * peer service). The adapter is chosen per call by the port's own flag, default OFF.
 */
export type PortName = 'booking' | 'provider-directory' | 'patient-identity' | 'pay' | 'pay-owner' | 'pay-admin-owner' | 'pay-ingress-owner' | 'jit-grant-owner' | 'comms-owner' | 'product-key-owner' | 'audit-drain' | 'audit-chain-reader' | 'notify' | OwnerPortName;
/** DS-5c: one port per owner-port token #441 did not cover (the three single-token ports of the PROVIDER zone). */
export type OwnerTokenPortName = 'owner-booking-event-reads' | 'owner-booking-intent-reads' | 'owner-booking-intent-tx' | 'owner-provider-directory-reads' | 'owner-provider-index-writes';
/** Stage 4 client ports for the in-database seams (ZoneReads, owner read/access ports, service handles): one pair per owning zone, plus the single-token ports. */
export type OwnerPortName = 'owner-read-provider' | 'owner-read-marketplace' | 'owner-write-provider' | 'owner-write-marketplace' | 'service-handle-provider' | 'service-handle-marketplace' | 'owner-read-platform' | OwnerTokenPortName;
export type CalleeZone = 'PROVIDER' | 'MARKETPLACE' | 'SHARED';

export interface OpDef {
  /** state-changing: an idempotency key is REQUIRED, the callee stores the result and replays it for the same key and body */
  mutating: boolean;
  /** per-call timeout of the HTTP adapter */
  timeoutMs: number;
  /** mutating op whose effect may be delivered later: on an unavailable peer the call is queued in the outbox and retried with the SAME key */
  durable?: boolean;
  /** per-call storage rules of the idempotent answer (e.g. keep a one-time secret out of the stored copy); input is the decoded request body */
  idempotency?: (input: any) => import('./idempotent-exec').IdempotencyOptions | undefined;
  /** transport retries after the first attempt (default: the transport's, 2). `0` = exactly one request and no Retry-After wait (a one-time-code send must never be re-sent by the transport) */
  retries?: number;
  /**
   * body hash stored next to the idempotent answer (default: plain sha256 of the raw body). An op whose body holds a secret returns a keyed hash of its NON-secret fields instead, so the stored hash cannot be
   * used to test guesses. `secret` is the pair secret that verified the request on the callee (the primary on the caller; undefined when none is configured), `idempotencyKey` the request key.
   */
  hashBody?: (input: any, rawBody: string, ctx: { secret?: string; idempotencyKey?: string }) => string;
}
export interface PortDef { name: PortName; callee: CalleeZone; description: string; ops: Record<string, OpDef> }

export type PortHandler = (input: any, ctx: PortCallContext) => Promise<unknown> | unknown;
export interface PortCallContext {
  port: PortName; op: string; idempotencyKey?: string; remote: boolean;
  /** callee clock: when the request reached this process (LOCAL: the call time). With `deadlineAtMs` it lets a handler stop work the caller has given up on (one clock, never the caller's). */
  receivedAtMs?: number;
  /** the verified caller name of a remote call (from the signed request), or the local caller name; budgets are per caller. */
  caller?: string;
  /** callee clock: `receivedAtMs + min(PORT_DEADLINE_CAP_MS, the relative x-kiorly-deadline-ms header)`; no header (and LOCAL) = the cap. */
  deadlineAtMs?: number;
}

/** The callee refused or failed in a way the caller must not retry blindly (4xx other than 409/429). */
export class PortError extends Error {
  constructor(public readonly status: number, public readonly code: string, message?: string, public readonly extra?: Record<string, unknown>, /** A 5xx the owner raised on purpose as its own domain answer (see DOMAIN_ANSWER_5XX_CODES): definitive, not a transport failure. */ public readonly domain?: boolean, /** `false`: a definitive-looking 4xx that must NOT be stored under the idempotency key (429): the key is released so a retry can run. Undefined = stored, as every 4xx is today. */ public readonly cacheable?: boolean) { super(message ?? code); }
}
/** Timeout, network error, 5xx/429 or open circuit: the outcome is UNKNOWN or the peer is down. Retry with the same idempotency key. */
export class PortUnavailableError extends PortError {
  constructor(code: 'PORT_TIMEOUT' | 'PORT_NETWORK' | 'PORT_5XX' | 'PORT_CIRCUIT_OPEN' | 'PORT_NOT_CONFIGURED' | 'PORT_IN_FLIGHT', message?: string) { super(503, code, message); }
  /** PORT_IN_FLIGHT: the callee still runs the first call with this key, so the outcome is UNCERTAIN (not a definitive refusal); retry with the SAME key or look up later. */
  get uncertain(): boolean { return this.code === 'PORT_IN_FLIGHT' || this.code === 'PORT_TIMEOUT'; }
}
export class PortNotWiredError extends PortError {
  constructor(port: string, op: string) { super(501, 'PORT_OP_NOT_WIRED', `${port}.${op} has a contract but no handler is wired yet`); }
}

/** The transport sends its attempt timeout as a RELATIVE header; the callee turns it into a deadline on its own clock. */
export const PORT_DEADLINE_HEADER = 'x-kiorly-deadline-ms';
export const PORT_DEADLINE_CAP_MS = 6_000;
/** Callee-side deadline: `receivedAtMs + min(capMs, header)`; an absent, zero, negative or malformed header gives the cap. Never reads a caller timestamp. */
export function portDeadlineAt(header: string | string[] | undefined, receivedAtMs: number, capMs: number = PORT_DEADLINE_CAP_MS): number {
  const t = (Array.isArray(header) ? header[0] : header)?.trim();
  const n = t && /^\d{1,9}$/.test(t) ? Number(t) : 0;
  return receivedAtMs + (n > 0 ? Math.min(capMs, n) : capMs);
}
export const PORT_PATH_PREFIX = '/api/v1/internal/ports';
export const portPath = (port: string, op: string) => `${PORT_PATH_PREFIX}/${port}/${op}`;
/** JSON round trip: both adapters hand the callee and the caller the same plain shapes (no Dates, classes or undefined slipping through in process only). */
export const wire = <T>(v: T): T => (v === undefined ? (undefined as T) : (JSON.parse(JSON.stringify(v)) as T));

/**
 * 5xx answers that are the owner's own definitive domain answer, not a transport failure (a domain command that cannot run because ITS dependency is missing keeps its code and status
 * across the port, exactly as in one process). Every other 5xx stays an unknown outcome: retried with the same key, counted against the breaker, answered 503 OWNER_PORT_UNAVAILABLE.
 */
export const DOMAIN_ANSWER_5XX_CODES: readonly string[] = ['DOMAIN_COMMAND_UNAVAILABLE'];

/** A Nest HttpException below 500 raised by a handler (not found, validation, conflict) is a definitive answer: it crosses the port as a PortError with the same status and code. */
export function toPortError(e: unknown): unknown {
  const he = e as { getStatus?: () => number; getResponse?: () => unknown };
  if (e instanceof PortError || typeof he?.getStatus !== 'function') return e;
  const status = he.getStatus();
  const r = he.getResponse?.();
  const code = typeof r === 'object' && r && typeof (r as { code?: unknown }).code === 'string' ? (r as { code: string }).code : `HTTP_${status}`;
  if (status >= 500) return DOMAIN_ANSWER_5XX_CODES.includes(code) ? new PortError(status, code, undefined, portErrorExtra(r), true) : e;
  return new PortError(status, code, undefined, portErrorExtra(r));
}

const EXTRA_MAX_BYTES = 2048;
/**
 * The owner's own client-facing 4xx body fields beyond `code` (for example the launch gate's `state`, `action`, `reason`) travel on the wire as `extra`, so the
 * caller answers its client the same body the owner would. Plain JSON only, capped; nothing is added for a 5xx (those never cross as an answer).
 */
export function portErrorExtra(r: unknown): Record<string, unknown> | undefined {
  if (!r || typeof r !== 'object' || Array.isArray(r)) return undefined;
  const { code: _c, statusCode: _s, ...rest } = r as Record<string, unknown>;
  if (!Object.keys(rest).length) return undefined;
  try { const j = wire(rest); return JSON.stringify(j).length <= EXTRA_MAX_BYTES ? j : undefined; } catch { return undefined; }
}
