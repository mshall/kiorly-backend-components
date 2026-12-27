import { createRemoteJWKSet, decodeJwt, jwtVerify, JWTPayload, JWTVerifyGetKey } from 'jose';
import { cfg } from '../common/config';
import { AUTH_READINESS, AuthKeyReadiness, AuthUnavailableError, isKeyUnavailableError, issuerJwksUrls } from './auth-readiness';

export const TOKEN_VERIFIER = 'KX_TOKEN_VERIFIER';

export interface TokenVerifier {
  verifyAccess(token: string): Promise<JWTPayload>;
  verifyLogout(token: string): Promise<JWTPayload>;
}

/** Verifies Kiorly Passport JWTs (RS256) against the issuer JWKS (KX-04, KA04). */
export class JoseTokenVerifier implements TokenVerifier {
  private jwks?: JWTVerifyGetKey;
  private privilegedJwks?: JWTVerifyGetKey;
  private readonly readiness?: AuthKeyReadiness;
  /**
   * `options.readiness` is the E2-T2 opt-in (Admin runtime): when present, a key-retrieval outage becomes `AuthUnavailableError` (503 `AUTH_UNAVAILABLE`, never a 401),
   * the outage is recorded against the readiness state, and verification is refused past the hard expiry. Absent, nothing below changes (existing roles).
   */
  constructor(private readonly keyResolver?: JWTVerifyGetKey, private readonly privilegedKeyResolver?: JWTVerifyGetKey, options?: { readiness?: AuthKeyReadiness }) {
    this.readiness = options?.readiness;
  }
  /** Only failures are recorded here: a key served from the resolver cache proves nothing about the issuer, so a green state comes from the warm-up probe alone. */
  private guarded(name: string, resolver: JWTVerifyGetKey): JWTVerifyGetKey {
    const readiness = this.readiness;
    if (!readiness) return resolver;
    return (async (header: Parameters<JWTVerifyGetKey>[0], input: Parameters<JWTVerifyGetKey>[1]) => {
      try {
        return await resolver(header, input);
      } catch (e) {
        // "No matching key" is a token problem on a healthy, non-empty key set (unknown kid: 401). It is an outage when the issuer's published set is
        // EMPTY (the same condition the probe calls a failure) or when this issuer is already not READY: then the process knows its keys are not trustworthy.
        const noMatch = (e as { code?: unknown } | null)?.code === 'ERR_JWKS_NO_MATCHING_KEY';
        const set = noMatch ? (resolver as unknown as { jwks?: () => { keys?: unknown[] } | undefined }).jwks?.() : undefined;
        const emptySet = noMatch && Array.isArray(set?.keys) && set.keys.length === 0;
        if (!(isKeyUnavailableError(e) || emptySet || (noMatch && readiness.issuerStateOf(name) !== 'READY'))) throw e;
        readiness.recordFailure(name);
        throw new AuthUnavailableError();
      }
    }) as JWTVerifyGetKey;
  }
  /** With readiness on, the key fetch is bounded by the same 2 s as the probe so resolver and probe cannot disagree on a slow issuer; without it, jose's own default as before. */
  private remoteOptions() {
    return this.readiness ? { cooldownDuration: 10_000, timeoutDuration: 2_000 } : { cooldownDuration: 10_000 };
  }
  private privilegedKeys(issuer: string): JWTVerifyGetKey {
    if (this.privilegedKeyResolver) return this.guarded('privileged', this.privilegedKeyResolver);
    this.privilegedJwks ??= createRemoteJWKSet(new URL(issuerJwksUrls({ oidcIssuer: cfg().oidcIssuer, oidcPrivilegedIssuer: issuer }).privileged as string), this.remoteOptions());
    return this.guarded('privileged', this.privilegedJwks);
  }
  private keys(): JWTVerifyGetKey {
    if (this.keyResolver) return this.guarded('access', this.keyResolver);
    this.jwks ??= createRemoteJWKSet(new URL(issuerJwksUrls({ oidcIssuer: cfg().oidcIssuer }).access), this.remoteOptions());
    return this.guarded('access', this.jwks);
  }
  /**
   * OIDC back-channel logout 2.6: a logout token is signed by the same issuer and carries the same `iss`/`aud`/`sub`/`sid`, so it must never be accepted as an access
   * token (it would authenticate the named subject with no roles). Recovery D, 17 Dec 2026: refused by its `events` / `event` claim.
   */
  static isLogoutToken(payload: JWTPayload): boolean {
    const ev = (payload as Record<string, unknown>).events;
    if (ev && typeof ev === 'object' && 'http://schemas.openid.net/event/backchannel-logout' in (ev as object)) return true;
    return typeof (payload as Record<string, unknown>).event === 'string' && /logout|subject\.deleted|session\.revoked/.test(String((payload as Record<string, unknown>).event));
  }
  async verifyAccess(token: string) {
    this.readiness?.assertUsable();
    const payload = await this.verifyAccessInner(token);
    if (JoseTokenVerifier.isLogoutToken(payload)) throw new Error('logout token presented as access token');
    return payload;
  }
  private async verifyAccessInner(token: string) {
    // The unverified `iss` only picks which of the two configured issuers must have signed it; jwtVerify then checks signature and issuer against that choice.
    const privileged = cfg().oidcPrivilegedIssuer;
    if (privileged && decodeJwt(token).iss === privileged) {
      return (await jwtVerify(token, this.privilegedKeys(privileged), { issuer: privileged, audience: cfg().oidcAudience, algorithms: ['RS256'] })).payload;
    }
    const { payload } = await jwtVerify(token, this.keys(), { issuer: cfg().oidcIssuer, audience: cfg().oidcAudience, algorithms: ['RS256', 'ES256'] });
    return payload;
  }
  async verifyLogout(token: string) {
    this.readiness?.assertUsable();
    const { payload } = await jwtVerify(token, this.keys(), { issuer: cfg().oidcIssuer, algorithms: ['RS256', 'ES256'] });
    return payload;
  }
}

/**
 * The verifier provider `AuthModule` registers. `AUTH_READINESS` is injected optionally: where nothing provides it (every existing role) the verifier is the
 * plain one, exactly as before; where `ReadinessModule` provides it (the Admin runtime) the verifier fails closed with `AUTH_UNAVAILABLE`.
 */
export const tokenVerifierProvider = {
  provide: TOKEN_VERIFIER,
  useFactory: (readiness?: AuthKeyReadiness) => new JoseTokenVerifier(undefined, undefined, readiness ? { readiness } : undefined),
  inject: [{ token: AUTH_READINESS, optional: true }],
};
