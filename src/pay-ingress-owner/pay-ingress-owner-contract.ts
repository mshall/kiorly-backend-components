import { randomUUID } from 'node:crypto';
import { payAdminOwnerRemoteMode } from '../common/ports/pay-admin-owner-port';

/**
 * Q-770 owner-side PSP webhook ingress contract (pure leaf: node:crypto plus the pay-admin-owner caller predicate; no Nest, Prisma, transport or pay import).
 *
 * `pay-ingress-owner` is its own narrow SHARED port (a fifth op on `pay-admin-owner` would edit files owned by the group 4/5 port): one mutating,
 * non-durable op `acceptPspWebhook`. The owner verifies the PSP signature against its own PspSetting (PayService.handlePspWebhook), dedupes on
 * `(psp, provider event id)` through the existing unique PayWebhookInbox row and answers `{ status, durable: true }` ONLY once a durable row exists.
 * Fail closed: anything else is a typed 503. The port is served only with SERVE=true and a caller allow-list; the query (some PSPs carry their signature
 * parameter there) is forwarded to verification unchanged and never logged, echoed or stored in an error message.
 *
 * 400 wire compatibility: the Marketplace ingress guard (`psp-ingress-guard-root.ts`, PR 726/749) passes an owner 400 through to the PSP only for the
 * existing code `PAY_ADMIN_OWNER_BAD_INPUT` and maps every other owner failure to a retryable 503. Forged/tampered/malformed PSP deliveries therefore
 * use that same 400 code (`PAY_INGRESS_OWNER_ERROR.BAD_INPUT`) so the caller-side guard stays unchanged; a transport or owner failure is the ingress's
 * own 503 code, which the guard maps to its typed retryable 503 as before.
 */
export const PAY_INGRESS_OWNER_PORT_NAME = 'pay-ingress-owner' as const;
export const PAY_INGRESS_OWNER_OPS = { acceptPspWebhook: true } as const;
export type PayIngressOwnerOp = keyof typeof PAY_INGRESS_OWNER_OPS;
export const PAY_INGRESS_OWNER_ERROR = {
  BAD_INPUT: 'PAY_ADMIN_OWNER_BAD_INPUT',
  UNAVAILABLE: 'PAY_INGRESS_OWNER_UNAVAILABLE',
  NOT_LOCAL: 'PAY_INGRESS_OWNER_NOT_LOCAL',
} as const;
export const PAY_INGRESS_OWNER_DOWN_REASON = 'PAY_INGRESS_OWNER_DOWN';
export const PAY_INGRESS_OWNER_CLIENT = Symbol('PAY_INGRESS_OWNER_CLIENT');
export const PAY_INGRESS_OWNER_ENV = Symbol('PAY_INGRESS_OWNER_ENV');

/**
 * Bounds of the closed input contract. Generous for real PSP callbacks. L3 (q285): the signed port carries `rawBody` as a JSON string inside the request envelope, so the
 * owner composition's JSON body limit must allow at least `PAY_INGRESS_OWNER_HTTP_BODY_LIMIT_BYTES` (8 MiB) — the service apps' `setupApp` sets an 8 MB global JSON
 * limit, which satisfies it, while a framework default (~100 kB) would answer 413 before the handler for a delivery this contract accepts. Header bound:
 * excess/unrepresentable headers are DROPPED (M1), never a rejection of a valid signed event.
 */
export const PAY_INGRESS_MAX_BODY_BYTES = 1_048_576;
/**
 * L3 (q285): the minimum HTTP JSON body limit the owner composition must configure for the signed port route. The 1 MiB `rawBody` travels as a JSON string inside the
 * request envelope (quotes/backslashes/newlines are escaped again), so 8 MiB is the safe ceiling; `configurePayIngressOwnerBodyLimit(app)` applies it.
 */
export const PAY_INGRESS_OWNER_HTTP_BODY_LIMIT_BYTES = 8 * 1024 * 1024;
export const PAY_INGRESS_MAX_HEADERS = 64;
export const PAY_INGRESS_MAX_HEADER_VALUE = 8_192;
export const PAY_INGRESS_MAX_QUERY = 64;
export const PAY_INGRESS_MAX_QUERY_VALUE = 2_048;
export const PAY_INGRESS_MAX_QUERY_KEY = 128;
/** Credential and hop-by-hop headers are never needed for signature verification; the owner drops them as defence in depth (the guard already strips credentials). */
export const PAY_INGRESS_DROPPED_HEADERS = [
  'authorization', 'proxy-authorization', 'cookie',
  'host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'te', 'trailer', 'proxy-authenticate', 'accept-encoding',
] as const;
const DROPPED = new Set<string>(PAY_INGRESS_DROPPED_HEADERS);
/**
 * M1 (q770r): unrepresentable headers are DROPPED, never refused. A header name outside the representable form (e.g. one with an underscore), a
 * non-string or over-long value, an excess header, or a duplicate spelling is irrelevant to the signed delivery; refusing it with 400 would make the
 * caller guard pass 400 to the PSP for a validly signed body and the PSP may not retry a 400. These headers are the ones the platform verifiers read
 * (Fake/fake-checkout `x-psp-signature`, Stripe `stripe-signature`, neutral `x-webhook-signature` + `x-webhook-timestamp`, synthetic/kashier); they are
 * kept first when the bounded copy reaches PAY_INGRESS_MAX_HEADERS, so a flood of junk headers can never push the signature header out. A delivery whose
 * signature header is still missing or wrong after dropping fails signature verification with the same 400 as before.
 *
 * L7 (q770h, corrected q770f): priority is THREE groups so a flood of signature-looking junk can never push a FIXED-LIST signature header out:
 * (1) the fixed list below, (2) adapter-named headers that look signature-relevant (name contains `signature` or `hmac`, or a `-sig`/`sig-` segment) in wire order,
 * (3) everything else in wire order. An adapter-named header shares group 2 with any junk that looks like a signature, so activation should prefer a fixed-list name
 * or add its header name to `PAY_INGRESS_SIGNATURE_HEADERS`. A name outside the representable `[a-z0-9-]` form (e.g. an underscore) is still dropped on the owner path
 * only, so activate an adapter only with a representable signature header name.
 */
export const PAY_INGRESS_SIGNATURE_HEADERS = [
  'x-psp-signature', 'stripe-signature', 'x-webhook-signature', 'x-webhook-timestamp',
  'x-synthetic-signature', 'x-kashier-signature', 'x-signature', 'x-hub-signature', 'x-hub-signature-256',
] as const;
const PRIORITY_HEADER = new Set<string>(PAY_INGRESS_SIGNATURE_HEADERS);
const SIGNATURE_LIKE_HEADER_RE = /(?:signature|hmac|(?:^|-)sig(?:$|-))/;
const isSignatureRelevant = (name: string): boolean => PRIORITY_HEADER.has(name) || SIGNATURE_LIKE_HEADER_RE.test(name);

type Env = Record<string, string | undefined>;

export interface PayIngressWebhookInput {
  psp: string;
  rawBody: string;
  headers: Record<string, string>;
  query: Record<string, string>;
}
/** The only durable acknowledgement: the owner inbox row exists (created now or by the first delivery of the same (psp, event id)). */
export interface PayIngressAck { status: string; durable: true }
export interface PayIngressOwnerClientLike { acceptPspWebhook(input: PayIngressWebhookInput): Promise<PayIngressAck> }
export type PayIngressMappedError = { status: number; code: string; reason?: string; retryable?: boolean };
export type PayIngressLocalHandler = (input: PayIngressWebhookInput) => Promise<unknown>;
export interface PayIngressLocalHandlers { acceptPspWebhook: PayIngressLocalHandler }

/** Typed plain error with own status/code so the pure leaf never imports Nest. Messages are fixed and never echo input, headers, query or peer text. */
export class PayIngressOwnerError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.name = 'PayIngressOwnerError';
    this.status = status;
    this.code = code;
  }
}

const isRecord = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === 'object' && !Array.isArray(v);
const isPlainObject = (v: unknown): v is Record<string, unknown> => isRecord(v) && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const badInput = () => new PayIngressOwnerError(400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT, 'invalid pay ingress input');
const unavailableError = (message = 'pay ingress owner unavailable') => new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, message);
const notLocalError = () => new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.NOT_LOCAL, 'this process is not the pay ingress owner');
const onlyKeys = (obj: Record<string, unknown>, allowed: readonly string[]) => {
  for (const k of Object.keys(obj)) if (!allowed.includes(k)) throw badInput();
};

const PSP_NAME_RE = /^[a-z][a-z0-9_]{0,31}$/;
const HEADER_NAME_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const KEY_RE = /^[A-Za-z0-9][A-Za-z0-9:_.-]{0,119}$/;
const ACK_STATUS_RE = /^[A-Za-z_]{1,64}$/;
const UNSAFE_QUERY_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function normalizeHeaders(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw badInput();
  const kept: Array<[string, string]> = [];
  const seen = new Set<string>();
  for (const [name, value] of Object.entries(raw)) {
    if (value === undefined || typeof value !== 'string') continue; // M1: unrepresentable value -> drop, never refuse the delivery
    const key = name.toLowerCase();
    if (!HEADER_NAME_RE.test(key)) continue; // M1: unrepresentable name (e.g. underscore, space, over-long) -> drop
    if (DROPPED.has(key)) continue; // defence in depth: credentials and hop-by-hop framing never reach the verifier or any log
    if (value.length > PAY_INGRESS_MAX_HEADER_VALUE) continue; // M1: over-long value -> drop
    if (seen.has(key)) continue; // two spellings of one header: the first representable value wins, later duplicates are dropped
    seen.add(key);
    kept.push([key, value]);
  }
  // Bounded copy (never a refusal): signature-relevant headers first so a flood of junk cannot push them out; remaining headers in wire order.
  const out: Record<string, string> = {};
  const add = (entry: [string, string]) => { if (Object.keys(out).length < PAY_INGRESS_MAX_HEADERS) out[entry[0]] = entry[1]; };
  for (const entry of kept) if (PRIORITY_HEADER.has(entry[0])) add(entry);
  for (const entry of kept) if (!PRIORITY_HEADER.has(entry[0]) && SIGNATURE_LIKE_HEADER_RE.test(entry[0])) add(entry);
  for (const entry of kept) if (!isSignatureRelevant(entry[0])) add(entry);
  return out;
}

function normalizeQuery(raw: unknown): Record<string, string> {
  if (raw === undefined) return {};
  if (!isPlainObject(raw)) throw badInput();
  const out: Record<string, string> = {};
  let count = 0;
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    if (typeof value !== 'string') throw badInput();
    if (key.length < 1 || key.length > PAY_INGRESS_MAX_QUERY_KEY || UNSAFE_QUERY_KEYS.has(key)) throw badInput();
    if (value.length > PAY_INGRESS_MAX_QUERY_VALUE) throw badInput();
    if (Object.prototype.hasOwnProperty.call(out, key)) throw badInput();
    out[key] = value; // preserved verbatim for the PSP signature parameter (e.g. Paymob `hmac`); never logged
    if (++count > PAY_INGRESS_MAX_QUERY) throw badInput();
  }
  return out;
}

/** Closed input contract: drops undefined-valued own keys first (never mutating the caller), refuses unknown keys and non-string values, lowercases headers. */
export function assertPayIngressWebhookInput(input: unknown): PayIngressWebhookInput {
  if (!isPlainObject(input)) throw badInput();
  const copy: Record<string, unknown> = { ...input };
  for (const k of Object.keys(copy)) if (copy[k] === undefined) delete copy[k];
  onlyKeys(copy, ['psp', 'rawBody', 'headers', 'query']);
  const psp = copy.psp;
  if (typeof psp !== 'string' || !PSP_NAME_RE.test(psp)) throw badInput();
  const rawBody = copy.rawBody;
  if (typeof rawBody !== 'string' || rawBody.length === 0 || Buffer.byteLength(rawBody, 'utf8') > PAY_INGRESS_MAX_BODY_BYTES) throw badInput();
  return { psp, rawBody, headers: normalizeHeaders(copy.headers), query: normalizeQuery(copy.query) };
}

/** Idempotency key of the mutating op: one key per logical delivery, the transport reuses it only for retries of that same delivery. */
export function assertPayIngressKey(key: unknown): string {
  if (typeof key !== 'string' || !KEY_RE.test(key)) throw badInput();
  return key;
}
export function newPayIngressKey(nonce?: string): string {
  return assertPayIngressKey(`pay-ingress:${nonce ?? randomUUID()}`);
}

/** The only shape that travels back as a durable ack: `{ status, durable: true }`; extra keys are stripped, a non-durable or malformed answer is a fixed 503. */
export function assertPayIngressAck(value: unknown): PayIngressAck {
  if (!isPlainObject(value)) throw unavailableError();
  const v = value as { status?: unknown; durable?: unknown };
  if (v.durable !== true || typeof v.status !== 'string' || !ACK_STATUS_RE.test(v.status)) throw unavailableError();
  return { status: v.status, durable: true };
}

/** Only an owner 400 with the guard pass-through code stays 400; every other remote failure is a fixed 503 with a fixed reason. */
export function mapPayIngressRemoteError(err: unknown): PayIngressMappedError {
  const e = (err && typeof err === 'object' ? err : {}) as { status?: unknown; code?: unknown };
  if (e.status === 400 && e.code === PAY_INGRESS_OWNER_ERROR.BAD_INPUT) return { status: 400, code: PAY_INGRESS_OWNER_ERROR.BAD_INPUT };
  return { status: 503, code: PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, reason: PAY_INGRESS_OWNER_DOWN_REASON, retryable: true };
}

const PSP_REFUSAL_CODES = new Set(['INVALID_PSP_SIGNATURE', 'INVALID_PSP_PAYLOAD']);
/**
 * Maps whatever the owner local path throws to the closed owner error surface. Only the two PSP verification refusals of the real PayService path become
 * 400 (as the guard pass-through code); every other error (DB, unexpected 400, timeout, unknown) becomes the fixed 503. The original message is never
 * copied: it could carry a query value, a header or a DB detail.
 */
export function mapPayIngressLocalError(err: unknown): PayIngressOwnerError {
  if (err instanceof PayIngressOwnerError) return err;
  const e = (err && typeof err === 'object' ? err : {}) as { status?: unknown; code?: unknown; getStatus?: () => unknown; getResponse?: () => unknown };
  let status: unknown = e.status;
  if (typeof e.getStatus === 'function') { try { status = e.getStatus(); } catch { /* keep the status we had */ } }
  let code: unknown = e.code;
  if (code === undefined && typeof e.getResponse === 'function') {
    try { const body = e.getResponse() as { code?: unknown } | undefined; code = body?.code; } catch { /* keep undefined */ }
  }
  if (status === 400 && typeof code === 'string' && PSP_REFUSAL_CODES.has(code)) {
    return new PayIngressOwnerError(400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT, 'invalid PSP delivery');
  }
  return unavailableError();
}

/**
 * Owner boot guard (fail closed, names only, never a value): the SERVE flag is strict (`true`/`false`/empty); serving requires a non-empty
 * SEPARATION_PORT_ALLOWED_CALLERS list; serving on a process that is a pay-admin-owner CALLER (the Marketplace business role) is refused.
 */
export function assertPayIngressOwnerBootEnv(env: Env = process.env): void {
  const sv = (env.SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE ?? '').trim().toLowerCase();
  if (sv !== '' && sv !== 'true' && sv !== 'false') throw new Error('SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE must be true or false');
  if (sv !== 'true') return;
  const raw = env.SEPARATION_PORT_ALLOWED_CALLERS ?? '';
  const parts = raw.split(',').map((s) => s.trim());
  if (!raw.trim() || parts.some((p) => !p)) throw new Error('SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE=true needs a non-empty SEPARATION_PORT_ALLOWED_CALLERS list');
  let remote: boolean;
  try { remote = payAdminOwnerRemoteMode(env); } catch { throw new Error('SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE must be true or false'); }
  if (remote) throw new Error('SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE=true cannot be combined with pay-admin-owner caller mode (SEPARATION_PORT_PAY_ADMIN_OWNER_REMOTE)');
}

/**
 * Pure owner handler: mode guard first (caller mode / malformed flag => 0 local calls), closed input and idempotency-key validation, local callback,
 * durable-ack validation. Never logs and never puts an input value in an error.
 */
export function createPayIngressOwnerPortHandler(
  local: PayIngressLocalHandlers,
  env: Env = process.env,
): (input?: unknown, ctx?: { idempotencyKey?: string }) => Promise<PayIngressAck> {
  return async (input?: unknown, ctx?: { idempotencyKey?: string }) => {
    let remote: boolean;
    try { remote = payAdminOwnerRemoteMode(env); } catch { throw unavailableError(); }
    if (remote) throw notLocalError(); // a pay-admin-owner caller never answers the ingress locally
    const v = assertPayIngressWebhookInput(input);
    assertPayIngressKey(ctx?.idempotencyKey);
    const cb = local?.acceptPspWebhook;
    if (typeof cb !== 'function') throw unavailableError();
    let raw: unknown;
    try { raw = await cb(v); } catch (e) { throw mapPayIngressLocalError(e); }
    return assertPayIngressAck(raw);
  };
}
