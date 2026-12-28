import { KIORLY_HEADERS } from '@kiorly/contracts';
import { PortServerController } from './port-server';
import { PortRegistry } from './port-registry';
import { MemoryPortStateStore } from './port-state-store';
import { PORT_MAX_SKEW_MS, signPortRequest } from './port-signing';
import { PORT_PATH_PREFIX } from './service-ports-public';

/**
 * Q-120: the callee's request-signature check (HMAC over timestamp, nonce, method, path, body hash; skew window; nonce once) is the only authentication of
 * every owner port. Each refusal below must answer the production status and code, must never reach the handler and must not claim a nonce.
 * Test-only secrets: fixed, obviously fake, never used anywhere else.
 */
const SECRET = 'test-only-port-secret-not-real-000000000000';
const PREVIOUS = 'test-only-previous-port-secret-not-real-1111';
const WRONG = 'test-only-wrong-port-secret-not-real-22222222';
const SHORT = 'test-only-short-secret'; // under 32 characters: counts as no secret
const PORT = 'service-handle-provider';
const OP = 'read';
const T0 = 1_900_000_000_000;
const path = (op = OP) => `${PORT_PATH_PREFIX}/${PORT}/${op}`;
const ENV = ['SEPARATION_PORT_SECRET', 'SEPARATION_PORT_SECRET_PREVIOUS', 'SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_SERVE', 'SEPARATION_PORT_ALLOWED_CALLERS'];
const lower = (h: Record<string, string>) => Object.fromEntries(Object.entries(h).map(([k, v]) => [k.toLowerCase(), v]));
const H = { key: KIORLY_HEADERS.clientKey.toLowerCase(), ts: KIORLY_HEADERS.timestamp.toLowerCase(), nonce: KIORLY_HEADERS.nonce.toLowerCase(), sig: KIORLY_HEADERS.signature.toLowerCase() };

type Sign = { caller?: string; secret?: string; now?: number; nonce?: string; body?: string; signedPath?: string; method?: string };
const sign = (o: Sign = {}) => {
  const body = o.body ?? JSON.stringify({ key: 'h1', method: 'get', args: [] });
  const s = signPortRequest({ caller: o.caller ?? 'marketplace', secret: o.secret ?? SECRET, method: o.method ?? 'POST', path: o.signedPath ?? path(), body, now: o.now ?? T0, nonce: o.nonce });
  return { headers: lower(s.headers as Record<string, string>), body };
};

describe('port server request-signature refusals (Q-120)', () => {
  const saved: Record<string, string | undefined> = {};
  beforeAll(() => { for (const k of ENV) saved[k] = process.env[k]; });
  afterAll(() => { for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; } });
  beforeEach(() => {
    jest.useFakeTimers({ now: T0 });
    for (const k of ENV) delete process.env[k];
    process.env.SEPARATION_PORT_SECRET = SECRET;
    process.env.SEPARATION_PORT_SERVICE_HANDLE_PROVIDER_SERVE = 'true';
  });
  afterEach(() => { jest.useRealTimers(); });

  const server = () => {
    const handler = jest.fn(async (input: unknown, _ctx: unknown) => ({ echoed: input }));
    const registry = new PortRegistry(); registry.register(PORT as never, OP, handler);
    const store = new MemoryPortStateStore(); const claim = jest.spyOn(store, 'claim');
    const ctl = new PortServerController(registry, store);
    const send = async (req: { headers: Record<string, string>; body: string; rawBody?: false; parsedBody?: unknown }, op = OP) => {
      let status = 0; let out: unknown;
      const res: any = { status(n: number) { status = n; return res; }, json(b: unknown) { out = b; }, setHeader() {} };
      await ctl.handle(PORT, op, { ...(req.rawBody === false ? {} : { rawBody: Buffer.from(req.body) }), headers: req.headers, body: req.parsedBody ?? JSON.parse(req.body) }, res);
      return { status, out };
    };
    return { handler, claim, send };
  };
  const refused = async (s: ReturnType<typeof server>, req: Parameters<ReturnType<typeof server>['send']>[0], status: number, code: string, op = OP) => {
    expect(await s.send(req, op)).toEqual({ status, out: { code } });
    expect(s.handler).not.toHaveBeenCalled();
  };

  it('control: a correctly signed request reaches the handler once with the signed body and the verified caller', async () => {
    const s = server(); const req = sign();
    expect(await s.send(req)).toEqual({ status: 200, out: { result: { echoed: JSON.parse(req.body) } } });
    expect(s.handler).toHaveBeenCalledTimes(1);
    expect(s.handler.mock.calls[0]![1]).toEqual(expect.objectContaining({ port: PORT, op: OP, remote: true, caller: 'marketplace' }));
    expect(s.claim).toHaveBeenCalledWith(`nonce:${req.headers[H.nonce]}`, expect.any(Number), expect.anything());
  });

  describe('signature', () => {
    it('tampered signature (one character flipped) is 401 BAD_SIGNATURE', async () => {
      const s = server(); const req = sign(); const sig = req.headers[H.sig]!;
      req.headers[H.sig] = (sig[0] === 'A' ? 'B' : 'A') + sig.slice(1);
      await refused(s, req, 401, 'BAD_SIGNATURE');
    });
    it('truncated signature is 401 BAD_SIGNATURE', async () => {
      const s = server(); const req = sign(); req.headers[H.sig] = req.headers[H.sig]!.slice(0, -1);
      await refused(s, req, 401, 'BAD_SIGNATURE');
    });
    it('signed with a key the server does not hold is 401 BAD_SIGNATURE', async () => {
      await refused(server(), sign({ secret: WRONG }), 401, 'BAD_SIGNATURE');
    });
    it('rotation: the previous secret is accepted, a third key is still 401 BAD_SIGNATURE', async () => {
      process.env.SEPARATION_PORT_SECRET_PREVIOUS = PREVIOUS;
      expect((await server().send(sign({ secret: PREVIOUS }))).status).toBe(200);
      await refused(server(), sign({ secret: WRONG }), 401, 'BAD_SIGNATURE');
    });
    it('no usable secret on the server (unset, or shorter than 32 characters) refuses every request, even one signed with that short value', async () => {
      delete process.env.SEPARATION_PORT_SECRET;
      await refused(server(), sign(), 401, 'BAD_SIGNATURE');
      process.env.SEPARATION_PORT_SECRET = SHORT;
      await refused(server(), sign({ secret: SHORT }), 401, 'BAD_SIGNATURE');
    });
  });

  describe('body and path binding', () => {
    it('raw body altered after signing is 401 BAD_SIGNATURE', async () => {
      const s = server(); const req = sign(); const altered = JSON.stringify({ key: 'h2', method: 'get', args: [] });
      await refused(s, { headers: req.headers, body: altered }, 401, 'BAD_SIGNATURE');
    });
    it('one appended byte of whitespace in the raw body is 401 BAD_SIGNATURE', async () => {
      const s = server(); const req = sign();
      await refused(s, { headers: req.headers, body: `${req.body} ` }, 401, 'BAD_SIGNATURE');
    });
    it('without a raw body, a parsed body that differs from the signed one is 401 BAD_SIGNATURE', async () => {
      const s = server(); const req = sign();
      await refused(s, { headers: req.headers, body: req.body, rawBody: false, parsedBody: { key: 'h2', method: 'get', args: [] } }, 401, 'BAD_SIGNATURE');
    });
    it('a request signed for another op of the same port is 401 BAD_SIGNATURE on this op', async () => {
      await refused(server(), sign({ signedPath: path('command') }), 401, 'BAD_SIGNATURE');
    });
    it('a request signed for GET is refused with 401 BAD_SIGNATURE on the POST route and claims no nonce (HTTP method is signed)', async () => {
      const s = server();
      await refused(s, sign({ method: 'GET' }), 401, 'BAD_SIGNATURE');
      expect(s.claim).not.toHaveBeenCalled();
    });
  });

  describe('timestamp window', () => {
    it(`${PORT_MAX_SKEW_MS / 1000} s is the window: exactly at the edge (past and future) is accepted`, async () => {
      expect((await server().send(sign({ now: T0 - PORT_MAX_SKEW_MS }))).status).toBe(200);
      expect((await server().send(sign({ now: T0 + PORT_MAX_SKEW_MS }))).status).toBe(200);
    });
    it('stale (1 ms past the window) is 401 STALE_TIMESTAMP', async () => {
      await refused(server(), sign({ now: T0 - PORT_MAX_SKEW_MS - 1 }), 401, 'STALE_TIMESTAMP');
    });
    it('future (1 ms past the window) is 401 STALE_TIMESTAMP', async () => {
      await refused(server(), sign({ now: T0 + PORT_MAX_SKEW_MS + 1 }), 401, 'STALE_TIMESTAMP');
    });
    it('stale by more than the partner 5 min default is 401 STALE_TIMESTAMP (the port window is tighter)', async () => {
      await refused(server(), sign({ now: T0 - 2 * PORT_MAX_SKEW_MS }), 401, 'STALE_TIMESTAMP');
    });
    it('window constant is literally 60_000 ms (60 s) and literal 60_000 / 60_001 ms boundaries hold independent of the constant', async () => {
      expect(PORT_MAX_SKEW_MS).toBe(60_000);
      expect((await server().send(sign({ now: T0 - 60_000 }))).status).toBe(200);
      expect((await server().send(sign({ now: T0 + 60_000 }))).status).toBe(200);
      await refused(server(), sign({ now: T0 - 60_001 }), 401, 'STALE_TIMESTAMP');
      await refused(server(), sign({ now: T0 + 60_001 }), 401, 'STALE_TIMESTAMP');
    });
    it('timestamps 90 s, 180 s and 300 s past the literal window are 401 STALE_TIMESTAMP (absolute millisecond offsets)', async () => {
      await refused(server(), sign({ now: T0 - 90_000 }), 401, 'STALE_TIMESTAMP');
      await refused(server(), sign({ now: T0 - 180_000 }), 401, 'STALE_TIMESTAMP');
      await refused(server(), sign({ now: T0 - 300_000 }), 401, 'STALE_TIMESTAMP');
    });
    it('non-numeric timestamp is 401 STALE_TIMESTAMP', async () => {
      const req = sign(); req.headers[H.ts] = 'yesterday';
      await refused(server(), req, 401, 'STALE_TIMESTAMP');
    });
    it('a stale signed request re-dated to now (timestamp header rewritten) is 401 BAD_SIGNATURE', async () => {
      const req = sign({ now: T0 - 10 * PORT_MAX_SKEW_MS }); req.headers[H.ts] = String(T0);
      await refused(server(), req, 401, 'BAD_SIGNATURE');
    });
  });

  describe('replay', () => {
    it('the same signed request twice: the second is 409 REPLAYED and the handler ran once', async () => {
      const s = server(); const req = sign();
      expect((await s.send(req)).status).toBe(200);
      expect(await s.send(req)).toEqual({ status: 409, out: { code: 'REPLAYED' } });
      expect(s.handler).toHaveBeenCalledTimes(1);
    });
    it('a captured request with a fresh nonce header is 401 BAD_SIGNATURE (the nonce is signed)', async () => {
      const s = server(); const req = sign();
      expect((await s.send(req)).status).toBe(200);
      s.handler.mockClear();
      await refused(s, { ...req, headers: { ...req.headers, [H.nonce]: 'test-only-fresh-nonce' } }, 401, 'BAD_SIGNATURE');
    });
    it('a refused request claims no nonce: a forged call cannot burn the nonce of a genuine one', async () => {
      const s = server(); const nonce = 'test-only-nonce-1';
      await refused(s, sign({ secret: WRONG, nonce }), 401, 'BAD_SIGNATURE');
      await refused(s, sign({ nonce, now: T0 - 2 * PORT_MAX_SKEW_MS }), 401, 'STALE_TIMESTAMP');
      expect(s.claim).not.toHaveBeenCalled();
      expect((await s.send(sign({ nonce }))).status).toBe(200);
    });
  });

  describe('headers and caller', () => {
    for (const h of ['key', 'ts', 'nonce', 'sig'] as const) {
      it(`missing ${KIORLY_HEADERS[({ key: 'clientKey', ts: 'timestamp', nonce: 'nonce', sig: 'signature' } as const)[h]]} is 401 BAD_SIGNATURE`, async () => {
        const s = server(); const req = sign(); delete req.headers[H[h]];
        await refused(s, req, 401, 'BAD_SIGNATURE');
        expect(s.claim).not.toHaveBeenCalled();
      });
    }
    it('blank signature header is 401 BAD_SIGNATURE', async () => {
      const req = sign(); req.headers[H.sig] = '  ';
      await refused(server(), req, 401, 'BAD_SIGNATURE');
    });
    it('a key id that is not a service key ("svc:<name>") is 401 BAD_SIGNATURE even with a valid signature', async () => {
      const req = sign(); req.headers[H.key] = 'marketplace';
      await refused(server(), req, 401, 'BAD_SIGNATURE');
      const partner = sign(); partner.headers[H.key] = 'pk_test_partner';
      await refused(server(), partner, 401, 'BAD_SIGNATURE');
    });
    it('caller not on the allow-list is 403 CALLER_NOT_ALLOWED with a valid signature, and claims no nonce', async () => {
      process.env.SEPARATION_PORT_ALLOWED_CALLERS = 'marketplace';
      const s = server();
      await refused(s, sign({ caller: 'provider' }), 403, 'CALLER_NOT_ALLOWED');
      expect(s.claim).not.toHaveBeenCalled();
      expect((await s.send(sign({ caller: 'marketplace' }))).status).toBe(200);
    });
  });
});
