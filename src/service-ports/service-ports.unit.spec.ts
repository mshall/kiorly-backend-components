import { CircuitBreaker } from './circuit-breaker';
import { PortError, PortUnavailableError } from './port-contract';
import { PORT_DEFS } from './port-definitions';
import { isPortRemote, isPortServed, portSecrets } from './port-config';
import { execIdempotent, IDEMPOTENCY_TTL_MS } from './idempotent-exec';
import { HttpPortTransport } from './http-port-transport';
import { MemoryPortStateStore } from './port-state-store';
import { OWNER_TOKEN_PORTS, SERVICE_HANDLE_EXPOSURE } from './owner-port-catalogue';
import { remoteBookingIntentTx } from './owner-port-clients';
import { decodeWire } from './port-wire-codec';
import { bodyHash, signPortRequest, verifyPortRequest } from './port-signing';

const SECRET = 'unit-test-pair-secret-0123456789abcdef-xyz';
const PATH = '/api/v1/internal/ports/booking/quote';

describe('port flags', () => {
  it('every port is OFF by default, in both directions', () => {
    for (const name of Object.keys(PORT_DEFS) as Array<keyof typeof PORT_DEFS>) { expect(isPortRemote(name, {})).toBe(false); expect(isPortServed(name, {})).toBe(false); }
  });
  it('only the literal "true" turns a port on; names map provider-directory to PROVIDER_DIRECTORY', () => {
    expect(isPortRemote('provider-directory', { SEPARATION_PORT_PROVIDER_DIRECTORY_REMOTE: 'true' })).toBe(true);
    expect(isPortRemote('booking', { SEPARATION_PORT_BOOKING_REMOTE: '1' })).toBe(false);
    expect(isPortServed('pay', { SEPARATION_PORT_PAY_SERVE: ' TRUE ' })).toBe(true);
  });
  it('a pair secret shorter than 32 characters is ignored', () => { expect(portSecrets({ SEPARATION_PORT_SECRET: 'short' })).toEqual([]); expect(portSecrets({ SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_SECRET_PREVIOUS: SECRET + '2' })).toHaveLength(2); });
});

describe('port signing', () => {
  const sign = (o: object = {}) => signPortRequest({ caller: 'marketplace', secret: SECRET, method: 'POST', path: PATH, body: '{"a":1}', ...o });
  it('verifies, never sends the secret, and names the caller', () => {
    const s = sign();
    expect(JSON.stringify(s.headers)).not.toContain(SECRET);
    expect(Object.keys(s.headers).map((k) => k.toLowerCase())).not.toContain('x-kiorly-client-secret');
    const r = verifyPortRequest({ headers: s.headers, method: 'POST', path: PATH, body: '{"a":1}', secrets: [SECRET] });
    expect(r).toMatchObject({ ok: true, caller: 'marketplace' });
  });
  it('rejects a changed body, path, method, secret and a stale timestamp', () => {
    const s = sign();
    const v = (o: object) => verifyPortRequest({ headers: s.headers, method: 'POST', path: PATH, body: '{"a":1}', secrets: [SECRET], ...o });
    expect(v({ body: '{"a":2}' })).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(v({ path: PATH + 'x' })).toMatchObject({ ok: false });
    expect(v({ method: 'GET' })).toMatchObject({ ok: false });
    expect(v({ secrets: ['another-secret-another-secret-another'] })).toMatchObject({ ok: false, reason: 'bad_signature' });
    expect(v({ now: Date.now() + 120_000 })).toMatchObject({ ok: false, reason: 'stale_timestamp' });
    expect(v({ secrets: [] })).toMatchObject({ ok: false, reason: 'no_secret' });
  });
  it('accepts the previous secret during rotation', () => {
    const s = sign();
    expect(verifyPortRequest({ headers: s.headers, method: 'POST', path: PATH, body: '{"a":1}', secrets: ['new-secret-new-secret-new-secret-xx', SECRET] }).ok).toBe(true);
  });
  it('rejects a key id that is not a service key', () => {
    const s = sign(); const h = { ...s.headers, 'X-Kiorly-Client-Key': 'partner-1' };
    expect(verifyPortRequest({ headers: h, method: 'POST', path: PATH, body: '{"a":1}', secrets: [SECRET] })).toMatchObject({ ok: false, reason: 'missing_headers' });
  });
});

describe('circuit breaker', () => {
  it('opens after the threshold, half-opens after the reset time for one probe, closes on success', () => {
    let t = 0; const b = new CircuitBreaker(3, 1000, () => t);
    expect(b.allow()).toBe(true); b.failure(); b.failure(); expect(b.state).toBe('closed'); b.failure();
    expect(b.state).toBe('open'); expect(b.allow()).toBe(false);
    t = 1500; expect(b.state).toBe('half-open'); expect(b.allow()).toBe(true); expect(b.allow()).toBe(false); // one probe only
    b.success(); expect(b.state).toBe('closed'); expect(b.allow()).toBe(true);
  });
});

describe('idempotent execution', () => {
  it('runs once per key and replays; same key with another body conflicts; 4xx is stored; 5xx is not', async () => {
    const store = new MemoryPortStateStore(); let n = 0;
    const run = async () => ({ n: ++n });
    expect((await execIdempotent(store, 's', 'k1', 'h1', run))).toMatchObject({ body: { n: 1 }, replayed: false });
    expect((await execIdempotent(store, 's', 'k1', 'h1', run))).toMatchObject({ body: { n: 1 }, replayed: true });
    await expect(execIdempotent(store, 's', 'k1', 'h2', run)).rejects.toMatchObject({ status: 409, code: 'IDEMPOTENCY_KEY_REUSED' });
    expect(n).toBe(1);
    const bad = async () => { n++; throw new PortError(422, 'NOPE'); };
    await expect(execIdempotent(store, 's', 'k2', 'h', bad)).rejects.toMatchObject({ status: 422 });
    await expect(execIdempotent(store, 's', 'k2', 'h', bad)).rejects.toMatchObject({ status: 422, code: 'NOPE' });
    expect(n).toBe(2); // second answer came from the store
    const boom = async () => { n++; throw new Error('db'); };
    await expect(execIdempotent(store, 's', 'k3', 'h', boom)).rejects.toThrow('db');
    await expect(execIdempotent(store, 's', 'k3', 'h', run)).resolves.toMatchObject({ replayed: false }); // released, so the retry runs
  });
  it('a concurrent call with the same key answers 409 REQUEST_IN_FLIGHT, not a second execution', async () => {
    const store = new MemoryPortStateStore(); let release!: () => void; let n = 0;
    const slow = () => new Promise((r) => { n++; release = () => r({ ok: true }); });
    const first = execIdempotent(store, 's', 'k', 'h', slow);
    await expect(execIdempotent(store, 's', 'k', 'h', slow)).rejects.toMatchObject({ status: 409, code: 'REQUEST_IN_FLIGHT' });
    release(); await first; expect(n).toBe(1);
  });
  it('the memory store expires keys', async () => {
    let t = 0; const s = new MemoryPortStateStore(() => t);
    expect(await s.claim('a', 100, { state: 'IN_FLIGHT', bodyHash: '' })).toBe(true); expect(await s.claim('a', 100, { state: 'IN_FLIGHT', bodyHash: '' })).toBe(false);
    t = 101; expect(await s.claim('a', 100, { state: 'IN_FLIGHT', bodyHash: '' })).toBe(true);
  });
});

describe('http transport', () => {
  const env = { SEPARATION_PEER_PROVIDER_URL: 'http://provider.test', SEPARATION_PORT_SECRET: SECRET, SEPARATION_PORT_CALLER: 'marketplace' };
  const ok = (body: unknown, status = 200) => ({ status, text: async () => JSON.stringify(body) }) as unknown as Response;
  const noSleep = async () => undefined;

  it('refuses a mutating call without an idempotency key and an unconfigured peer', async () => {
    const t = new HttpPortTransport({ env, fetchImpl: jest.fn() as never });
    await expect(t.call(PORT_DEFS.booking, 'hold', {})).rejects.toMatchObject({ status: 400, code: 'IDEMPOTENCY_KEY_REQUIRED' });
    await expect(new HttpPortTransport({ env: {}, fetchImpl: jest.fn() as never }).call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_NOT_CONFIGURED' });
  });
  it('sends a signed request with the key, a fresh nonce on every attempt, and retries a 503 with the SAME key', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const f = jest.fn(async (url: string, init: RequestInit) => { calls.push({ url, init }); return calls.length < 3 ? ok({}, 503) : ok({ result: { held: true } }); });
    const t = new HttpPortTransport({ env, fetchImpl: f as never, sleep: noSleep });
    await expect(t.call(PORT_DEFS.booking, 'hold', { slot: 1 }, 'hold:bk1')).resolves.toEqual({ held: true });
    expect(calls).toHaveLength(3);
    const nonces = calls.map((c) => (c.init.headers as Record<string, string>)['X-Kiorly-Nonce']);
    expect(new Set(nonces).size).toBe(3);
    expect(calls.every((c) => (c.init.headers as Record<string, string>)['idempotency-key'] === 'hold:bk1')).toBe(true);
    expect(calls[0].url).toBe('http://provider.test/api/v1/internal/ports/booking/hold');
    const h = calls[2].init.headers as Record<string, string>;
    expect(verifyPortRequest({ headers: h, method: 'POST', path: '/api/v1/internal/ports/booking/hold', body: calls[2].init.body as string, secrets: [SECRET] }).ok).toBe(true);
    expect(bodyHash(calls[2].init.body as string)).toHaveLength(64);
  });
  it('the owner\'s own 503 domain answer (DOMAIN_COMMAND_UNAVAILABLE) is definitive: kept with its code, status and fields, no retry; any other 503 is still retried as an unknown outcome', async () => {
    const f = jest.fn(async () => ok({ code: 'DOMAIN_COMMAND_UNAVAILABLE', extra: { faked: false, message: 'plans door missing' }, domain: true }, 503));
    const t = new HttpPortTransport({ env, fetchImpl: f as never, sleep: noSleep, breakerThreshold: 1 });
    await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ status: 503, code: 'DOMAIN_COMMAND_UNAVAILABLE', domain: true, extra: { faked: false } });
    expect(f).toHaveBeenCalledTimes(1);
    await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ code: 'DOMAIN_COMMAND_UNAVAILABLE' }); // the breaker never opened on a domain answer
    const g = jest.fn(async () => ok({ code: 'DOMAIN_COMMAND_UNAVAILABLE' }, 503)); // no domain marker (not from a port server): still a transport failure
    await expect(new HttpPortTransport({ env, fetchImpl: g as never, sleep: noSleep, retries: 1 }).call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ code: 'PORT_5XX' });
    expect(g.mock.calls.length).toBeGreaterThan(1);
  });
  it('a 4xx is definitive: no retry, not counted against the breaker', async () => {
    const f = jest.fn(async () => ok({ code: 'SLOT_TAKEN' }, 409));
    const t = new HttpPortTransport({ env, fetchImpl: f as never, sleep: noSleep, breakerThreshold: 1 });
    await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ status: 409, code: 'SLOT_TAKEN' });
    await expect(t.call(PORT_DEFS.booking, 'hold', {}, 'k')).rejects.toMatchObject({ status: 409 });
    expect(f).toHaveBeenCalledTimes(2); expect(t.breaker('booking').state).toBe('closed');
  });
  it('timeouts and network errors become PortUnavailableError and open the breaker, which then fails fast without calling', async () => {
    const f = jest.fn(async () => { const e = new Error('t'); e.name = 'TimeoutError'; throw e; });
    const t = new HttpPortTransport({ env, fetchImpl: f as never, sleep: noSleep, retries: 0, breakerThreshold: 2 });
    await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_TIMEOUT' });
    await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toBeInstanceOf(PortUnavailableError);
    await expect(t.call(PORT_DEFS.booking, 'quote', {})).rejects.toMatchObject({ code: 'PORT_CIRCUIT_OPEN' });
    expect(f).toHaveBeenCalledTimes(2);
  });

  it('redactStored keeps a one-time secret out of the stored copy; the first call answers it, a replay answers the redacted shape', async () => {
    const store = new MemoryPortStateStore();
    const run = async () => ({ id: 'enr_1', code: 'SECRET-CODE', shownOnce: true });
    const opts = { redactStored: (b: any) => ({ ...b, code: null, shownOnce: false }), replayBody: (s: any) => ({ ...s, replayed: true }), ttlMs: 60_000 };
    const first = await execIdempotent(store, 's', 'enrol:1', 'h', run, opts);
    expect(first).toMatchObject({ replayed: false, body: { code: 'SECRET-CODE', shownOnce: true } });
    expect(JSON.stringify(await store.read('idem:s:enrol:1'))).not.toContain('SECRET-CODE');
    expect(await execIdempotent(store, 's', 'enrol:1', 'h', run, opts)).toMatchObject({ replayed: true, body: { id: 'enr_1', code: null, shownOnce: false, replayed: true } });
  });

  it('partnerEnrolment.create is exposed as a strict command whose one-time code never reaches the stored copy', async () => {
    const ex = SERVICE_HANDLE_EXPOSURE.partnerEnrolment;
    expect(ex).toMatchObject({ zone: 'PROVIDER', read: [], command: ['create'] });
    expect(ex.bestEffort).toBeUndefined();
    const opts = ex.idempotency!.create;
    const store = new MemoryPortStateStore();
    const run = async () => ({ id: 'enr_1', code: 'SECRET-CODE', shownOnce: true });
    const first = await execIdempotent(store, 's', 'enrol:lead_1', 'h', run, opts);
    expect(first.body).toMatchObject({ code: 'SECRET-CODE', shownOnce: true });
    expect(JSON.stringify(await store.read('idem:s:enrol:lead_1'))).not.toContain('SECRET-CODE');
    expect((await execIdempotent(store, 's', 'enrol:lead_1', 'h', run, opts)).body).toMatchObject({ id: 'enr_1', code: null, shownOnce: false, replayed: true });
  });

  it('partnerEnrolment.create wire: drops the caller db, strips idempotencyKey from the arguments and uses it as the business key; a call without one is refused', () => {
    const w = SERVICE_HANDLE_EXPOSURE.partnerEnrolment.wire!.create;
    const db = { tx: true };
    expect(w(['actor', { kind: 'CLINIC', label: 'Lab One', idempotencyKey: 'enrol:req_1:first' }, db])).toEqual({ args: ['actor', { kind: 'CLINIC', label: 'Lab One' }], businessKey: 'enrol:req_1:first' });
    expect(() => w(['actor', { kind: 'CLINIC', label: 'Lab One' }, db])).toThrow(/idempotencyKey/);
  });

  it('the site plan handles expose named reads and strict commands only (no generic proxy, no best effort)', () => {
    const e = SERVICE_HANDLE_EXPOSURE;
    expect(e.sitePlans.read).toContain('clinicPlans');
    for (const k of ['sitePlans', 'offers', 'planPriceProposals']) {
      expect(e[k].zone).toBe('PROVIDER');
      expect(e[k].bestEffort).toBeUndefined();
      expect([...e[k].read, ...e[k].command]).not.toContain('call');
      expect(e[k].read.filter((m) => e[k].command.includes(m))).toEqual([]);
    }
    expect(e.offers.command).toEqual(expect.arrayContaining(['approve', 'reject', 'rollback']));
    expect(e.planPriceProposals.command).toEqual(['propose', 'withdraw', 'reject', 'approve']);
  });

  it('booking intent token ports: defined, owned by the provider, default OFF; the tx port never sends the caller transaction and keys its state change', async () => {
    for (const n of ['owner-booking-intent-reads', 'owner-booking-intent-tx'] as const) {
      expect(PORT_DEFS[n]).toBeDefined();
      expect(OWNER_TOKEN_PORTS[n].zone).toBe('PROVIDER');
      expect(isPortRemote(n, {})).toBe(false);
      expect(isPortServed(n, {})).toBe(false);
    }
    expect(OWNER_TOKEN_PORTS['owner-booking-intent-tx'].kind).toBe('tx');
    expect(PORT_DEFS['owner-booking-intent-tx'].ops).toMatchObject({ count: { mutating: false }, updateMany: { mutating: true } });
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const tx = remoteBookingIntentTx({ call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return op === 'count' ? 3 : { count: 2 }; } } as any);
    const FAKE_TX = { secretClient: true } as any;
    expect(await tx.count(FAKE_TX, { where: { sub: 's' } })).toBe(3);
    expect(await tx.updateMany(FAKE_TX, { where: { id: 'b1' }, data: { status: 'CANCELLED' } })).toEqual({ count: 2 });
    expect(JSON.stringify(calls)).not.toContain('secretClient');
    expect(decodeWire(calls[1].input.args)).toEqual({ where: { id: 'b1' }, data: { status: 'CANCELLED' } });
    expect(calls[0].key).toBeUndefined();
    expect(calls[1].key).toMatch(/^booking-intent:updateMany:/);
  });

  it('the remaining stage 4 handles: one read, strict commands, and the lab relay is keyed by the event id', () => {
    const e = SERVICE_HANDLE_EXPOSURE;
    expect(e.professionalCalendar).toMatchObject({ read: ['entries'], command: [] });
    expect(e.partnerOnboarding).toMatchObject({ read: [], command: ['pause', 'resume'] });
    expect(e.labClient.command).toEqual(['relayResultDeliveryEvent']);
    for (const k of ['professionalCalendar', 'partnerOnboarding', 'labClient']) expect(e[k].bestEffort).toBeUndefined();
    const w = e.labClient.wire!.relayResultDeliveryEvent([{ eventId: 'ev1', x: 1 }, 'reg']);
    expect(w).toEqual({ args: [{ eventId: 'ev1', x: 1 }, 'reg'], businessKey: 'lab-result:ev1' });
    expect(() => e.labClient.wire!.relayResultDeliveryEvent([{}])).toThrow(/eventId/);
  });

  it('LAB_CLINIC_RELAY: both relay commands are strict, keyed by event id or order+lab, and an event without an id never shares a key', () => {
    const lab = SERVICE_HANDLE_EXPOSURE.lab;
    expect(lab.command).toEqual(['forwardToClinic', 'notePerformingLab']);
    expect(lab.bestEffort).toBeUndefined();
    expect(lab.wire!.forwardToClinic(['LabResultReleased', { orderId: 'o1' }, 'ev9']).businessKey).toBe('lab-relay:LabResultReleased:ev9');
    const a = lab.wire!.forwardToClinic(['LabOrderStatusChanged', { orderId: 'o1' }, undefined]).businessKey;
    const b = lab.wire!.forwardToClinic(['LabOrderStatusChanged', { orderId: 'o1' }, undefined]).businessKey;
    expect(a).toMatch(/^lab-relay:LabOrderStatusChanged:/);
    expect(a).not.toBe(b);
    expect(lab.wire!.notePerformingLab(['o1', 'labA']).businessKey).toBe('lab-note:o1:labA');
    expect(() => lab.wire!.notePerformingLab(['o1', ''])).toThrow(/performingLabId/);
  });

  it('ops tokens: OPS_BOOKINGS and OPS_CATALOG methods are exposed on the booking and catalog handles, writes are strict', () => {
    const e = SERVICE_HANDLE_EXPOSURE;
    expect(e.booking.read).toEqual(expect.arrayContaining(['opsList', 'opsTimeline', 'liquidity']));
    expect(e.booking.command).toEqual(['reconcileNightly', 'applyAttributionCorrection', 'createIntent', 'release', 'confirm', 'cancel', 'reschedule', 'depositCheckout']);
    expect(e.catalog.read).toEqual(expect.arrayContaining(['opsList', 'homeGateMetric']));
    expect(e.catalog.command).toEqual(expect.arrayContaining(['syncOnce']));
    expect(e.catalog.bestEffort).toEqual(['track', 'updateRating']); // syncOnce is NOT best effort
    expect(e.booking.bestEffort).toBeUndefined();
  });

  it('the stored copy never outlives the cap: ttlMs is clamped to the 24 h default and to at least 1 s', async () => {
    let now = 0; const store = new MemoryPortStateStore(() => now);
    await execIdempotent(store, 's', 'short', 'h', async () => ({ ok: 1 }), { ttlMs: 5_000 });
    await execIdempotent(store, 's', 'long', 'h', async () => ({ ok: 1 }), { ttlMs: 10 * IDEMPOTENCY_TTL_MS });
    now = 6_000;
    expect(await store.read('idem:s:short')).toBeUndefined();
    expect(await store.read('idem:s:long')).toBeDefined();
    now = IDEMPOTENCY_TTL_MS + 1;
    expect(await store.read('idem:s:long')).toBeUndefined();
  });
});

describe('HttpPortTransport breaker environment tuning', () => {
  const stateAfter = (env: Record<string, string>, failures: number) => {
    const t = new HttpPortTransport({ env: env as never });
    const b = t.breaker('owner-read-marketplace' as never);
    for (let i = 0; i < failures; i++) b.failure();
    return b.state;
  };
  it('defaults are unchanged: opens after 5 failures', () => {
    expect(stateAfter({}, 4)).toBe('closed');
    expect(stateAfter({}, 5)).toBe('open');
  });
  it('SEPARATION_PORT_BREAKER_THRESHOLD makes the breaker lenient, still fail-closed once reached', () => {
    expect(stateAfter({ SEPARATION_PORT_BREAKER_THRESHOLD: '50' }, 49)).toBe('closed');
    expect(stateAfter({ SEPARATION_PORT_BREAKER_THRESHOLD: '50' }, 50)).toBe('open');
  });
  it('SEPARATION_PORT_BREAKER_RESET_MS sets the half-open delay', () => {
    let now = 0;
    const t = new HttpPortTransport({ env: { SEPARATION_PORT_BREAKER_RESET_MS: '200' } as never, now: () => now });
    const b = t.breaker('owner-read-marketplace' as never);
    for (let i = 0; i < 5; i++) b.failure();
    now = 199; expect(b.state).toBe('open');
    now = 200; expect(b.state).toBe('half-open');
  });
  it('an invalid value keeps the default (never disables the breaker)', () => {
    for (const v of ['0', '-1', 'abc', '', '1.5', '1e3']) expect(stateAfter({ SEPARATION_PORT_BREAKER_THRESHOLD: v }, 5)).toBe('open');
  });
  it('an explicit option wins over the environment', () => {
    const t = new HttpPortTransport({ env: { SEPARATION_PORT_BREAKER_THRESHOLD: '50' } as never, breakerThreshold: 2 });
    const b = t.breaker('owner-read-marketplace' as never); b.failure(); b.failure();
    expect(b.state).toBe('open');
  });
});

