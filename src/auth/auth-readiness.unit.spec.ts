import { describe, expect, it, jest } from '@jest/globals';
import {
  AUTH_UNAVAILABLE_CODE, AuthKeyReadiness, AuthKeyWarmup, AuthUnavailableError, isAuthUnavailableError, isKeyUnavailableError, issuerJwksUrls,
} from './auth-readiness';

/** E2-T2 (risk 4): fail-closed readiness of the token verification keys. Every helper here is pure: the clock and the timers are injected, nothing reads env. */
const clock = (start = 1_000_000) => { let t = start; return { now: () => t, advance: (ms: number) => { t += ms; } }; };
const mk = (names = ['access', 'privileged'], hardExpiryMs = 60_000) => { const c = clock(); return { c, r: new AuthKeyReadiness({ issuers: names, hardExpiryMs, now: c.now }) }; };

describe('AuthKeyReadiness state machine', () => {
  it('starts WARMING: never ready, never a fake green, not yet refused for expiry', () => {
    const { r } = mk();
    expect(r.state()).toBe('WARMING');
    expect(r.isReady()).toBe(false);
    expect(() => r.assertUsable()).not.toThrow();
  });
  it('WARMING is a bounded cold-start grace, never an unbounded state: an issuer with no good probe hard-expires hardExpiryMs after the readiness started (Kimi blocker 1)', () => {
    const { c, r } = mk();
    r.recordFailure('access'); r.recordFailure('privileged');
    c.advance(59_999);
    expect(r.state()).toBe('WARMING');
    expect(() => r.assertUsable()).not.toThrow();
    c.advance(1);
    expect(r.state()).toBe('UNAVAILABLE');
    expect(() => r.assertUsable()).toThrow(AuthUnavailableError);
    c.advance(24 * 3_600_000);
    expect(r.state()).toBe('UNAVAILABLE');
    expect(() => r.assertUsable()).toThrow(AuthUnavailableError);
  });
  it('a never-warmed issuer expires even when another issuer is healthy', () => {
    const { c, r } = mk();
    r.recordSuccess('access');
    c.advance(30_000); r.recordSuccess('access');
    c.advance(30_000); r.recordSuccess('access');
    expect(r.snapshot().issuers.privileged.state).toBe('UNAVAILABLE');
    expect(r.state()).toBe('UNAVAILABLE');
  });
  it('is READY only when every configured issuer has a good key fetch', () => {
    const { r } = mk();
    r.recordSuccess('access');
    expect(r.state()).toBe('WARMING');
    expect(r.isReady()).toBe(false);
    r.recordSuccess('privileged');
    expect(r.state()).toBe('READY');
    expect(r.isReady()).toBe(true);
  });
  it('a single configured issuer is enough when the privileged issuer is not configured', () => {
    const { r } = mk(['access']);
    r.recordSuccess('access');
    expect(r.isReady()).toBe(true);
  });
  it('a failed refresh makes it DEGRADED: not ready at once, authentication still allowed on cached keys until the hard expiry', () => {
    const { c, r } = mk();
    r.recordSuccess('access'); r.recordSuccess('privileged');
    c.advance(5_000);
    r.recordFailure('access');
    expect(r.state()).toBe('DEGRADED');
    expect(r.isReady()).toBe(false);
    expect(() => r.assertUsable()).not.toThrow();
  });
  it('hard expiry: no good fetch for hardExpiryMs is UNAVAILABLE even if nobody recorded a failure (a dead refresh loop cannot keep it green)', () => {
    const { c, r } = mk();
    r.recordSuccess('access'); r.recordSuccess('privileged');
    c.advance(59_999);
    expect(r.state()).toBe('READY');
    c.advance(1);
    expect(r.state()).toBe('UNAVAILABLE');
    expect(r.isReady()).toBe(false);
    expect(() => r.assertUsable()).toThrow(AuthUnavailableError);
  });
  it('one stale issuer is enough to be UNAVAILABLE (the privileged issuer cannot hide behind the access issuer)', () => {
    const { c, r } = mk();
    r.recordSuccess('access'); r.recordSuccess('privileged');
    c.advance(40_000); r.recordSuccess('access');
    c.advance(30_000);
    expect(r.state()).toBe('UNAVAILABLE');
  });
  it('recovers without a restart: a good fetch after UNAVAILABLE is READY again and clears the failure count', () => {
    const { c, r } = mk(['access']);
    r.recordSuccess('access');
    c.advance(120_000); r.recordFailure('access'); r.recordFailure('access');
    expect(r.state()).toBe('UNAVAILABLE');
    r.recordSuccess('access');
    expect(r.state()).toBe('READY');
    expect(r.snapshot().issuers.access.consecutiveFailures).toBe(0);
  });
  it('an issuer that never succeeded stays WARMING after failures (not DEGRADED, not usable as "had keys")', () => {
    const { r } = mk(['access']);
    r.recordFailure('access');
    expect(r.state()).toBe('WARMING');
    expect(r.isReady()).toBe(false);
  });
  it('an unknown issuer name is ignored, never creates readiness', () => {
    const { r } = mk(['access']);
    r.recordSuccess('someone-else');
    expect(r.isReady()).toBe(false);
  });
  it('snapshot carries state, ages and counters but no key material or URL', () => {
    const { c, r } = mk(['access']);
    r.recordSuccess('access'); c.advance(1500); r.recordFailure('access');
    const s = r.snapshot();
    expect(s).toEqual({ state: 'DEGRADED', hardExpiryMs: 60_000, issuers: { access: { state: 'DEGRADED', lastOkAgeMs: 1500, consecutiveFailures: 1 } } });
    expect(JSON.stringify(s)).not.toMatch(/http|kid|jwk/i);
  });
  it('refuses a non-positive or non-finite hard expiry and an empty issuer list (cannot be configured open)', () => {
    const c = clock();
    expect(() => new AuthKeyReadiness({ issuers: ['a'], hardExpiryMs: 0, now: c.now })).toThrow();
    expect(() => new AuthKeyReadiness({ issuers: ['a'], hardExpiryMs: Number.NaN, now: c.now })).toThrow();
    expect(() => new AuthKeyReadiness({ issuers: [], hardExpiryMs: 1000, now: c.now })).toThrow();
  });
  it('is pure: it does not read the real clock or env (a frozen injected clock fully determines every answer)', () => {
    const spy = jest.spyOn(Date, 'now');
    const { r } = mk(['access']);
    r.recordSuccess('access'); r.state(); r.isReady(); r.snapshot();
    expect(spy).not.toHaveBeenCalled();
    spy.mockRestore();
  });
});

describe('isKeyUnavailableError (what counts as a key outage, never a bad token)', () => {
  const e = (code: string, message = 'x') => Object.assign(new Error(message), { code });
  it('timeouts, unreachable endpoints and unusable key sets are outages', () => {
    expect(isKeyUnavailableError(e('ERR_JWKS_TIMEOUT'))).toBe(true);
    expect(isKeyUnavailableError(e('ERR_JWKS_INVALID'))).toBe(true);
    expect(isKeyUnavailableError(e('ERR_JOSE_GENERIC', 'Expected 200 OK from the JSON Web Key Set HTTP response'))).toBe(true);
    expect(isKeyUnavailableError(new TypeError('fetch failed'))).toBe(true);
    expect(isKeyUnavailableError(e('ECONNREFUSED'))).toBe(true);
  });
  it('a token problem is never an outage: expired, bad signature, wrong claims, unknown kid, malformed', () => {
    for (const code of ['ERR_JWT_EXPIRED', 'ERR_JWS_SIGNATURE_VERIFICATION_FAILED', 'ERR_JWT_CLAIM_VALIDATION_FAILED', 'ERR_JWKS_NO_MATCHING_KEY', 'ERR_JWKS_MULTIPLE_MATCHING_KEYS', 'ERR_JWS_INVALID', 'ERR_JWT_INVALID', 'ERR_JOSE_ALG_NOT_ALLOWED']) {
      expect(isKeyUnavailableError(e(code))).toBe(false);
    }
  });
  it('anything that is not an Error object is not an outage (fail to the 401 path, never invent a 503)', () => {
    expect(isKeyUnavailableError(undefined)).toBe(false);
    expect(isKeyUnavailableError('boom')).toBe(false);
    expect(isKeyUnavailableError(null)).toBe(false);
  });
});

describe('AuthUnavailableError', () => {
  it('has the distinct stable code AUTH_UNAVAILABLE and is recognised across copies by code, not only by class', () => {
    const err = new AuthUnavailableError();
    expect(err.code).toBe(AUTH_UNAVAILABLE_CODE);
    expect(AUTH_UNAVAILABLE_CODE).toBe('AUTH_UNAVAILABLE');
    expect(isAuthUnavailableError(err)).toBe(true);
    expect(isAuthUnavailableError(Object.assign(new Error('x'), { code: 'AUTH_UNAVAILABLE' }))).toBe(true);
    expect(isAuthUnavailableError(new Error('x'))).toBe(false);
    expect(isAuthUnavailableError(Object.assign(new Error('x'), { code: 'INVALID_TOKEN' }))).toBe(false);
  });
  it('carries no cause text, issuer URL or key detail in its message', () => {
    expect(new AuthUnavailableError().message).not.toMatch(/http|jwks|kid/i);
  });
});

describe('issuerJwksUrls (pure derivation from a config object, identical to the verifier)', () => {
  it('derives the access and privileged URLs and omits an unset privileged issuer', () => {
    expect(issuerJwksUrls({ oidcIssuer: 'https://id.example.test/', oidcPrivilegedIssuer: '' })).toEqual({ access: 'https://id.example.test/jwks' });
    expect(issuerJwksUrls({ oidcIssuer: 'https://id.example.test', oidcPrivilegedIssuer: 'https://p.example.test/' })).toEqual({
      access: 'https://id.example.test/jwks', privileged: 'https://p.example.test/.well-known/jwks.json',
    });
  });
});

describe('AuthKeyWarmup (boot warm-up and refresh, injected fetch and scheduler)', () => {
  const okFetch = (n = 1) => jest.fn<(url: string, init: { signal: AbortSignal }) => Promise<{ ok: boolean; status: number; json: () => Promise<unknown> }>>().mockResolvedValue({ ok: true, status: 200, json: async () => ({ keys: Array.from({ length: n }, () => ({ kty: 'RSA' })) }) });
  const make = (fetchFn: ReturnType<typeof okFetch>, urls: Record<string, string> = { access: 'https://a.test/jwks', privileged: 'https://p.test/jwks' }) => {
    const c = clock();
    const r = new AuthKeyReadiness({ issuers: Object.keys(urls), hardExpiryMs: 60_000, now: c.now });
    const timers: Array<() => void> = [];
    const cleared: unknown[] = [];
    const w = new AuthKeyWarmup({ readiness: r, urls, fetchFn: fetchFn as never, timeoutMs: 2000, intervalMs: 15_000, jitter: () => 0, setIntervalFn: ((f: () => void) => { timers.push(f); return timers.length; }) as never, clearIntervalFn: ((h: unknown) => { cleared.push(h); }) as never });
    return { c, r, w, timers, cleared };
  };
  it('cold start does not block: onModuleInit returns before any fetch resolves, and live is unaffected', async () => {
    const releases: Array<() => void> = [];
    const slow = jest.fn(() => new Promise<never>((res) => { releases.push(() => res({ ok: true, status: 200, json: async () => ({ keys: [{}] }) } as never)); }));
    const { w, r } = make(slow as never);
    const started = w.onModuleInit();
    expect(started).toBeUndefined();
    expect(r.isReady()).toBe(false);
    expect(releases).toHaveLength(2);
    releases.forEach((f) => f());
    await w.warm();
    expect(r.isReady()).toBe(true);
  });
  it('warm-up marks each issuer READY on a 200 with a non-empty key set', async () => {
    const { w, r } = make(okFetch());
    await w.warm();
    expect(r.isReady()).toBe(true);
  });
  it('an empty key set, a non-200 and a thrown fetch are failures, never success', async () => {
    for (const f of [okFetch(0), jest.fn(async () => ({ ok: false, status: 503, json: async () => ({}) })), jest.fn(async () => { throw new TypeError('fetch failed'); })]) {
      const { w, r } = make(f as never, { access: 'https://a.test/jwks' });
      await w.warm();
      expect(r.isReady()).toBe(false);
      expect(r.snapshot().issuers.access.consecutiveFailures).toBe(1);
    }
  });
  it('key outage then recovery without restart: ready goes false, then true on the next refresh', async () => {
    const f = okFetch();
    const { c, w, r, timers } = make(f, { access: 'https://a.test/jwks' });
    await w.warm();
    expect(r.isReady()).toBe(true);
    f.mockRejectedValueOnce(new TypeError('fetch failed'));
    c.advance(15_000);
    await w.warm();
    expect(r.state()).toBe('DEGRADED');
    c.advance(15_000);
    await w.warm();
    expect(r.isReady()).toBe(true);
    expect(timers.length).toBeGreaterThanOrEqual(0);
  });
  it('a fetch that ignores the abort signal and never settles cannot pin the round: the probe times out, records a failure and the next round starts (hardening)', async () => {
    const f = jest.fn(() => new Promise<never>(() => undefined));
    const { w, r } = make(f as never, { access: 'https://a.test/jwks' });
    const w2 = new AuthKeyWarmup({ readiness: r, urls: { access: 'https://a.test/jwks' }, fetchFn: f as never, timeoutMs: 20, intervalMs: 1000, jitter: () => 0, setIntervalFn: (() => 1) as never, clearIntervalFn: (() => undefined) as never });
    void w;
    await w2.warm();
    expect(r.snapshot().issuers.access.consecutiveFailures).toBe(1);
    await w2.warm();
    expect(f).toHaveBeenCalledTimes(2);
    expect(r.snapshot().issuers.access.consecutiveFailures).toBe(2);
  });
  it('a body that never settles is bounded the same way', async () => {
    const f = jest.fn(async () => ({ ok: true, status: 200, json: () => new Promise<never>(() => undefined) }));
    const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    const w = new AuthKeyWarmup({ readiness: r, urls: { access: 'https://a.test/jwks' }, fetchFn: f as never, timeoutMs: 20, jitter: () => 0, setIntervalFn: (() => 1) as never, clearIntervalFn: (() => undefined) as never });
    await w.warm();
    expect(r.snapshot().issuers.access.consecutiveFailures).toBe(1);
  });
  it('each probe is bounded by an abort signal (a hung issuer cannot hold the loop forever)', async () => {
    const f = okFetch();
    const { w } = make(f, { access: 'https://a.test/jwks' });
    await w.warm();
    expect(f.mock.calls[0][1].signal).toBeInstanceOf(AbortSignal);
  });
  it('schedules a refresh timer on init and clears it on destroy', () => {
    const { w, timers, cleared } = make(okFetch());
    w.onModuleInit();
    expect(timers).toHaveLength(1);
    w.onModuleDestroy();
    expect(cleared).toHaveLength(1);
  });
});
