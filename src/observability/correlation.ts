import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes, randomUUID } from 'node:crypto';

/**
 * Correlation across service hops (AH-C5 F8, AH-V11b F1): `x-request-id` plus W3C `traceparent`.
 * Inbound values are untrusted. A request id is kept only if it is 1..64 characters of [A-Za-z0-9._:-] (no whitespace, CR/LF, quotes or separators, so it is
 * safe to echo in a header and to log); a traceparent is kept only if it is exactly version 00, lowercase hex, with a non-zero trace id and parent id.
 * Anything else is dropped and a fresh value is generated. Never throws on bad input.
 */
export const REQUEST_ID_HEADER = 'x-request-id';
export const TRACEPARENT_HEADER = 'traceparent';
export const REQUEST_ID_MAX_LENGTH = 64;

const REQUEST_ID_RE = /^[A-Za-z0-9._:-]{1,64}$/;
const TRACEPARENT_RE = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/;
const ZERO_TRACE = '0'.repeat(32), ZERO_SPAN = '0'.repeat(16);

export interface CorrelationContext {
  requestId: string;
  traceId: string;
  /** This service's span for the request. */
  spanId: string;
  /** The caller's span id when a valid inbound traceparent was accepted. */
  parentSpanId?: string;
  /** Two hex characters (W3C trace-flags). */
  traceFlags: string;
}

type HeaderBag = Record<string, string | string[] | undefined>;
const headerOf = (h: HeaderBag | undefined, name: string): string | undefined => {
  if (!h) return undefined;
  const v = h[name] ?? h[name.toLowerCase()];
  if (Array.isArray(v)) return v.length === 1 ? v[0] : undefined; // a repeated header is ambiguous: treat as absent
  return typeof v === 'string' ? v : undefined;
};

/** Returns the id when it is acceptable, else undefined. Oversized input is rejected, not truncated. */
export function sanitizeRequestId(v: unknown): string | undefined {
  return typeof v === 'string' && v.length <= REQUEST_ID_MAX_LENGTH && REQUEST_ID_RE.test(v) ? v : undefined;
}

export function parseTraceparent(v: unknown): { traceId: string; parentSpanId: string; traceFlags: string } | undefined {
  if (typeof v !== 'string' || v.length !== 55) return undefined; // length check first: never run a pattern over an arbitrarily long value
  const m = TRACEPARENT_RE.exec(v);
  if (!m || m[1] === ZERO_TRACE || m[2] === ZERO_SPAN) return undefined;
  return { traceId: m[1], parentSpanId: m[2], traceFlags: m[3] };
}

export const formatTraceparent = (c: { traceId: string; spanId: string; traceFlags: string }): string => `00-${c.traceId}-${c.spanId}-${c.traceFlags}`;
const newSpanId = (): string => { let s: string; do s = randomBytes(8).toString('hex'); while (s === ZERO_SPAN); return s; };
const newTraceId = (): string => { let s: string; do s = randomBytes(16).toString('hex'); while (s === ZERO_TRACE); return s; };

/** Builds the context for an inbound request from its (untrusted) headers. */
export function resolveCorrelation(headers?: HeaderBag): CorrelationContext {
  const tp = parseTraceparent(headerOf(headers, TRACEPARENT_HEADER));
  return {
    requestId: sanitizeRequestId(headerOf(headers, REQUEST_ID_HEADER)) ?? randomUUID(),
    traceId: tp?.traceId ?? newTraceId(),
    spanId: newSpanId(),
    parentSpanId: tp?.parentSpanId,
    traceFlags: tp?.traceFlags ?? '00',
  };
}

const als = new AsyncLocalStorage<CorrelationContext>();
export const currentCorrelation = (): CorrelationContext | undefined => als.getStore();
export const runWithCorrelation = <T>(ctx: CorrelationContext, fn: () => T): T => als.run(ctx, fn);

/**
 * Express/Nest (express adapter) compatible middleware: `app.use(correlationMiddleware())`. Sets `req.correlation`, echoes `x-request-id` on the response
 * (validated value only) and runs the rest of the request inside the correlation scope.
 */
export function correlationMiddleware() {
  return (req: { headers?: HeaderBag; correlation?: CorrelationContext }, res: { setHeader?: (n: string, v: string) => unknown }, next: (e?: unknown) => void): void => {
    const ctx = resolveCorrelation(req.headers);
    req.correlation = ctx;
    res.setHeader?.(REQUEST_ID_HEADER, ctx.requestId);
    als.run(ctx, () => next());
  };
}

/** Fields to spread into a structured log line: `logger.log({ msg, ...correlationLogFields() })`. Empty outside a correlated request. */
export function correlationLogFields(ctx: CorrelationContext | undefined = currentCorrelation()): { requestId?: string; traceId?: string; spanId?: string } {
  return ctx ? { requestId: ctx.requestId, traceId: ctx.traceId, spanId: ctx.spanId } : {};
}

/**
 * Headers for an outgoing service call. Empty outside a correlated request, so a caller that never installed the middleware sends exactly what it sent before.
 * The outgoing traceparent carries a fresh child span id of this service's span.
 */
export function outboundCorrelationHeaders(ctx: CorrelationContext | undefined = currentCorrelation()): Record<string, string> {
  if (!ctx) return {};
  return { [REQUEST_ID_HEADER]: ctx.requestId, [TRACEPARENT_HEADER]: formatTraceparent({ traceId: ctx.traceId, spanId: newSpanId(), traceFlags: ctx.traceFlags }) };
}
