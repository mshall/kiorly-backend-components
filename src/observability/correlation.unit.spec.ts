import { correlationLogFields, correlationMiddleware, currentCorrelation, outboundCorrelationHeaders, parseTraceparent, resolveCorrelation, runWithCorrelation, sanitizeRequestId } from './correlation';
import { HttpPortTransport } from '../service-ports/http-port-transport';
import { PORT_DEFS } from '../service-ports/port-definitions';

const TP = '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01';

describe('sanitizeRequestId', () => {
  it('accepts normal ids', () => { expect(sanitizeRequestId('req-1.a_b:c')).toBe('req-1.a_b:c'); expect(sanitizeRequestId('a'.repeat(64))).toHaveLength(64); });
  it.each([['empty', ''], ['oversized', 'a'.repeat(65)], ['huge', 'a'.repeat(100_000)], ['CRLF injection', 'abc\r\nSet-Cookie: x=1'], ['LF', 'a\nb'], ['space', 'a b'], ['quote', 'a"b'], ['semicolon', 'a;b'], ['comma', 'a,b'], ['unicode', 'ключ'], ['NUL', 'a\u0000b']])('rejects %s', (_n, v) => expect(sanitizeRequestId(v)).toBeUndefined());
  it('rejects non-strings', () => { for (const v of [undefined, null, 1, {}, ['a']]) expect(sanitizeRequestId(v)).toBeUndefined(); });
});

describe('parseTraceparent', () => {
  it('parses a valid header', () => expect(parseTraceparent(TP)).toEqual({ traceId: '0af7651916cd43dd8448eb211c80319c', parentSpanId: 'b7ad6b7169203331', traceFlags: '01' }));
  it.each([['uppercase', TP.toUpperCase()], ['version ff', 'ff' + TP.slice(2)], ['version 01', '01' + TP.slice(2)], ['zero trace id', `00-${'0'.repeat(32)}-b7ad6b7169203331-01`], ['zero parent id', `00-0af7651916cd43dd8448eb211c80319c-${'0'.repeat(16)}-01`], ['short', TP.slice(0, 54)], ['trailing junk', TP + 'x'], ['non-hex', TP.replace('0af7', 'zzzz')], ['CRLF', TP.slice(0, 54) + '\n'], ['oversized', TP + 'a'.repeat(100_000)], ['empty', '']])('rejects %s', (_n, v) => expect(parseTraceparent(v)).toBeUndefined());
  it('rejects non-strings', () => { for (const v of [undefined, 5, ['x']]) expect(parseTraceparent(v)).toBeUndefined(); });
});

describe('resolveCorrelation', () => {
  it('adopts valid inbound values and starts a child span', () => {
    const c = resolveCorrelation({ 'x-request-id': 'abc-1', traceparent: TP });
    expect(c).toMatchObject({ requestId: 'abc-1', traceId: '0af7651916cd43dd8448eb211c80319c', parentSpanId: 'b7ad6b7169203331', traceFlags: '01' });
    expect(c.spanId).toMatch(/^[0-9a-f]{16}$/); expect(c.spanId).not.toBe('b7ad6b7169203331');
  });
  it('generates fresh values when absent', () => {
    const c = resolveCorrelation({});
    expect(c.requestId).toMatch(/^[0-9a-f-]{36}$/); expect(c.traceId).toMatch(/^[0-9a-f]{32}$/); expect(c.parentSpanId).toBeUndefined(); expect(c.traceFlags).toBe('00');
    expect(resolveCorrelation(undefined).requestId).toBeTruthy();
  });
  it('replaces malformed values instead of echoing them', () => {
    const bad = 'bad\r\nx: y';
    const c = resolveCorrelation({ 'x-request-id': bad, traceparent: 'garbage' });
    // Structural check (a random hex UUID may legitimately contain the substring "bad"): the untrusted value is replaced by a fresh generated UUID.
    expect(c.requestId).not.toBe(bad); expect(c.requestId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/); expect(c.traceId).toMatch(/^[0-9a-f]{32}$/); expect(c.parentSpanId).toBeUndefined();
  });
  it('treats a repeated header as absent and caps oversized input', () => {
    expect(resolveCorrelation({ 'x-request-id': ['a', 'b'] }).requestId).not.toBe('a');
    expect(resolveCorrelation({ 'x-request-id': 'a'.repeat(5000) }).requestId).toHaveLength(36);
  });
});

describe('middleware and propagation', () => {
  it('scopes the context, echoes a validated request id and sets req.correlation', () => {
    const set: Record<string, string> = {}; const req: any = { headers: { 'x-request-id': 'r-9', traceparent: TP } };
    let inside: unknown;
    correlationMiddleware()(req, { setHeader: (n, v) => { set[n] = v; } }, () => { inside = currentCorrelation(); });
    expect(inside).toBe(req.correlation); expect(set['x-request-id']).toBe('r-9'); expect(currentCorrelation()).toBeUndefined();
  });
  it('never echoes an injected header value', () => {
    const set: Record<string, string> = {};
    correlationMiddleware()({ headers: { 'x-request-id': 'a\r\nSet-Cookie: s=1' } }, { setHeader: (n, v) => { set[n] = v; } }, () => undefined);
    expect(set['x-request-id']).toMatch(/^[0-9a-f-]{36}$/);
  });
  it('log fields are empty outside a scope and carry ids inside', () => {
    expect(correlationLogFields()).toEqual({});
    const c = resolveCorrelation({ 'x-request-id': 'L1' });
    runWithCorrelation(c, () => expect(correlationLogFields()).toEqual({ requestId: 'L1', traceId: c.traceId, spanId: c.spanId }));
  });
  it('outbound headers: none outside a scope; same trace and a new span inside', () => {
    expect(outboundCorrelationHeaders()).toEqual({});
    const c = resolveCorrelation({ 'x-request-id': 'O1', traceparent: TP });
    const h = runWithCorrelation(c, () => outboundCorrelationHeaders());
    expect(h['x-request-id']).toBe('O1');
    const p = parseTraceparent(h.traceparent)!; expect(p.traceId).toBe(c.traceId); expect(p.parentSpanId).not.toBe(c.spanId); expect(p.traceFlags).toBe('01');
  });
});

describe('signed port transport', () => {
  const env = { SEPARATION_PORT_SECRET: 's'.repeat(32), SEPARATION_PORT_CALLER: 'marketplace', SEPARATION_PEER_PROVIDER_URL: 'http://peer.test' };
  async function headersSent(opts: object, ctx?: ReturnType<typeof resolveCorrelation>): Promise<Record<string, string>> {
    let seen: Record<string, string> = {};
    const fetchImpl = (async (_u: string, init: { headers: Record<string, string> }) => { seen = init.headers; return new Response(JSON.stringify({ result: 1 }), { status: 200 }); }) as unknown as typeof fetch;
    const t = new HttpPortTransport({ env, fetchImpl, ...opts });
    await (ctx ? runWithCorrelation(ctx, () => t.call(PORT_DEFS.booking, 'quote', {})) : t.call(PORT_DEFS.booking, 'quote', {}));
    return seen;
  }
  it('adds nothing without a correlation scope (existing callers unchanged)', async () => {
    const h = await headersSent({});
    expect(h['x-request-id']).toBeUndefined(); expect(h.traceparent).toBeUndefined(); expect(h['content-type']).toBe('application/json');
  });
  it('forwards ids inside a scope and can be switched off', async () => {
    const c = resolveCorrelation({ 'x-request-id': 'T1', traceparent: TP });
    const h = await headersSent({}, c);
    expect(h['x-request-id']).toBe('T1'); expect(parseTraceparent(h.traceparent)?.traceId).toBe(c.traceId);
    const off = await headersSent({ propagateCorrelation: false }, c);
    expect(off['x-request-id']).toBeUndefined(); expect(off.traceparent).toBeUndefined();
  });
});
