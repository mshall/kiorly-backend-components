import { createRemoteJWKSet, decodeJwt, jwtVerify, JWTPayload, JWTVerifyGetKey } from 'jose';
import { cfg } from '../common/config';

export const TOKEN_VERIFIER = 'KX_TOKEN_VERIFIER';

export interface TokenVerifier {
  verifyAccess(token: string): Promise<JWTPayload>;
  verifyLogout(token: string): Promise<JWTPayload>;
}

/** Verifies Kiorly Passport JWTs (RS256) against the issuer JWKS (KX-04, KA04). */
export class JoseTokenVerifier implements TokenVerifier {
  private jwks?: JWTVerifyGetKey;
  private privilegedJwks?: JWTVerifyGetKey;
  constructor(private readonly keyResolver?: JWTVerifyGetKey, private readonly privilegedKeyResolver?: JWTVerifyGetKey) {}
  private privilegedKeys(issuer: string): JWTVerifyGetKey {
    if (this.privilegedKeyResolver) return this.privilegedKeyResolver;
    this.privilegedJwks ??= createRemoteJWKSet(new URL(`${issuer.replace(/\/$/, '')}/.well-known/jwks.json`), { cooldownDuration: 10_000 });
    return this.privilegedJwks;
  }
  private keys(): JWTVerifyGetKey {
    if (this.keyResolver) return this.keyResolver;
    this.jwks ??= createRemoteJWKSet(new URL(`${cfg().oidcIssuer.replace(/\/$/, '')}/jwks`), { cooldownDuration: 10_000 });
    return this.jwks;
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
    const { payload } = await jwtVerify(token, this.keys(), { issuer: cfg().oidcIssuer, algorithms: ['RS256', 'ES256'] });
    return payload;
  }
}
