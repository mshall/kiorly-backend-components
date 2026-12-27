import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { SignJWT, exportJWK, generateKeyPair, type JWTVerifyGetKey } from 'jose';
import { AuthKeyReadiness, AuthUnavailableError, isAuthUnavailableError } from './auth-readiness';
import { JoseTokenVerifier } from './token-verifier';

/** E2-T2 (risk 4): key outage, expired keys, tampering and recovery against real signatures. Env is set here in the spec only; the helpers under test never read it. */
const ISS = 'https://id.example.test';
const PRIV = 'https://priv.example.test';
const AUD = 'kiorly-api';
const saved = { ...process.env };
beforeAll(() => { process.env.OIDC_ISSUER = ISS; process.env.OIDC_PRIVILEGED_ISSUER = PRIV; process.env.OIDC_AUDIENCE = AUD; });
afterAll(() => { process.env = saved; });

async function signer(kid: string) {
  const { publicKey, privateKey } = await generateKeyPair('RS256');
  const jwk = { ...(await exportJWK(publicKey)), kid, alg: 'RS256', use: 'sig' };
  const resolver: JWTVerifyGetKey = (async () => publicKey) as never;
  const sign = (iss: string, extra: { exp?: string | number; aud?: string } = {}) => new SignJWT({ kx_roles: ['patient'] }).setProtectedHeader({ alg: 'RS256', kid }).setIssuer(iss).setAudience(extra.aud ?? AUD).setSubject('u1').setIssuedAt().setExpirationTime(extra.exp ?? '5m').sign(privateKey);
  return { jwk, resolver, sign, privateKey };
}
const clock = () => { let t = 5_000_000; return { now: () => t, advance: (ms: number) => { t += ms; } }; };
const outageErr = () => Object.assign(new Error('timeout'), { code: 'ERR_JWKS_TIMEOUT' });

describe('JoseTokenVerifier with readiness (opt-in)', () => {
  it('baseline: without the readiness option a key outage still surfaces as the plain error (existing roles unchanged, the guard answers 401)', async () => {
    const s = await signer('k1');
    const v = new JoseTokenVerifier((async () => { throw outageErr(); }) as never);
    const err = await v.verifyAccess(await s.sign(ISS)).catch((e) => e);
    expect(isAuthUnavailableError(err)).toBe(false);
  });
  it('a good token verifies, but verification never makes readiness green by itself (a cached key proves nothing about the issuer); only the warm-up probe does', async () => {
    const s = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    const v = new JoseTokenVerifier(s.resolver, undefined, { readiness: r });
    expect((await v.verifyAccess(await s.sign(ISS))).sub).toBe('u1');
    expect(r.state()).toBe('WARMING');
    expect(r.isReady()).toBe(false);
  });
  it('a probe failure is not masked by later successful verifications from cached keys: it stays DEGRADED, never green', async () => {
    const s = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    r.recordSuccess('access'); r.recordFailure('access');
    const v = new JoseTokenVerifier(s.resolver, undefined, { readiness: r });
    await v.verifyAccess(await s.sign(ISS));
    expect(r.state()).toBe('DEGRADED');
  });
  it('privileged issuer tokens use the privileged resolver only (the access resolver is never consulted)', async () => {
    const s = await signer('kp'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access', 'privileged'], hardExpiryMs: 60_000, now: c.now });
    r.recordSuccess('access'); r.recordSuccess('privileged');
    const v = new JoseTokenVerifier((async () => { throw new Error('access resolver must not be used'); }) as never, s.resolver, { readiness: r });
    expect((await v.verifyAccess(await s.sign(PRIV))).iss).toBe(PRIV);
    expect(r.isReady()).toBe(true);
  });
  it('key outage while fetching keys: AuthUnavailableError (503 path), failure recorded, readiness not ready', async () => {
    const s = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    r.recordSuccess('access');
    const v = new JoseTokenVerifier((async () => { throw outageErr(); }) as never, undefined, { readiness: r });
    await expect(v.verifyAccess(await s.sign(ISS))).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(r.state()).toBe('DEGRADED');
    expect(r.isReady()).toBe(false);
  });
  it('a network-level failure (fetch failed) is also an outage, not a 401', async () => {
    const s = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    const v = new JoseTokenVerifier((async () => { throw new TypeError('fetch failed'); }) as never, undefined, { readiness: r });
    await expect(v.verifyAccess(await s.sign(ISS))).rejects.toBeInstanceOf(AuthUnavailableError);
  });
  it('hard expiry: refuses before touching any key, even if the resolver would succeed (stale keys are never trusted)', async () => {
    const s = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    r.recordSuccess('access'); c.advance(60_000);
    const resolver = jest.fn(s.resolver as never);
    const v = new JoseTokenVerifier(resolver as never, undefined, { readiness: r });
    await expect(v.verifyAccess(await s.sign(ISS))).rejects.toBeInstanceOf(AuthUnavailableError);
    expect(resolver).not.toHaveBeenCalled();
  });
  it('recovery without restart: after UNAVAILABLE a good fetch (warm-up or verification) makes the same verifier accept tokens again', async () => {
    const s = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    r.recordSuccess('access'); c.advance(61_000);
    const v = new JoseTokenVerifier(s.resolver, undefined, { readiness: r });
    const tok = await s.sign(ISS, { exp: '1h' });
    await expect(v.verifyAccess(tok)).rejects.toBeInstanceOf(AuthUnavailableError);
    r.recordSuccess('access');
    expect((await v.verifyAccess(tok)).sub).toBe('u1');
  });
  it('an expired token is a token problem: plain rejection, not AUTH_UNAVAILABLE, and no failure is recorded against the keys', async () => {
    const s = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    r.recordSuccess('access');
    const v = new JoseTokenVerifier(s.resolver, undefined, { readiness: r });
    const err = await v.verifyAccess(await s.sign(ISS, { exp: Math.floor(Date.now() / 1000) - 3600 })).catch((e) => e);
    expect(isAuthUnavailableError(err)).toBe(false);
    expect((err as { code?: string }).code).toBe('ERR_JWT_EXPIRED');
    expect(r.isReady()).toBe(true);
    expect(r.snapshot().issuers.access.consecutiveFailures).toBe(0);
  });
  it('a tampered token, a wrong audience and a wrong issuer are plain rejections, never 503', async () => {
    const s = await signer('k1'); const other = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    r.recordSuccess('access');
    const v = new JoseTokenVerifier(s.resolver, undefined, { readiness: r });
    const wrongKey = await other.sign(ISS);
    for (const tok of [wrongKey, await s.sign(ISS, { aud: 'someone-else' }), await s.sign('https://evil.example.test'), 'not.a.jwt', '']) {
      const err = await v.verifyAccess(tok).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(isAuthUnavailableError(err)).toBe(false);
    }
    expect(r.isReady()).toBe(true);
  });
  it('an unknown kid is a token problem and does not count as an outage or as a failed refresh', async () => {
    const s = await signer('k1'); const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    r.recordSuccess('access');
    const v = new JoseTokenVerifier((async () => { throw Object.assign(new Error('no match'), { code: 'ERR_JWKS_NO_MATCHING_KEY' }); }) as never, undefined, { readiness: r });
    const err = await v.verifyAccess(await s.sign(ISS)).catch((e) => e);
    expect(isAuthUnavailableError(err)).toBe(false);
    expect(r.state()).toBe('READY');
  });
  it('a logout token is still refused as an access token with readiness on', async () => {
    const { publicKey, privateKey } = await generateKeyPair('RS256');
    const c = clock();
    const r = new AuthKeyReadiness({ issuers: ['access'], hardExpiryMs: 60_000, now: c.now });
    const v = new JoseTokenVerifier((async () => publicKey) as never, undefined, { readiness: r });
    const tok = await new SignJWT({ events: { 'http://schemas.openid.net/event/backchannel-logout': {} } }).setProtectedHeader({ alg: 'RS256' }).setIssuer(ISS).setAudience(AUD).setSubject('u1').setExpirationTime('5m').sign(privateKey);
    await expect(v.verifyAccess(tok)).rejects.toThrow('logout token');
  });
});
