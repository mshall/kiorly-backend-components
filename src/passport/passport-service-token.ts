import { Injectable } from '@nestjs/common';
import { cfg } from '../common/config';

/**
 * G-XP-01 2b-A: access tokens of this platform's Passport service identity (client credentials, client_secret_basic), per resource, cached until
 * 60 s before expiry. The secret comes from a REFERENCE (env:NAME, or an injected aws-sm:/huawei-csms: path), never from code or the database.
 * The token endpoint is read from the issuer's discovery document (never typed into code).
 */
export class ServiceTokenError extends Error { constructor(readonly code: 'NOT_CONFIGURED' | 'TOKEN_REFUSED' | 'IDP_UNREACHABLE') { super(code); } }

export function resolveRef(ref: string, env: NodeJS.ProcessEnv = process.env): string | null {
  const m = /^env:([A-Z][A-Z0-9_]{1,127})$/.exec(ref);
  const name = m ? m[1]! : ref.replace(/^(aws-sm|huawei-csms):/, '').split('#')[0]!.toUpperCase().replace(/[^A-Z0-9]/g, '_');
  const v = env[name];
  return v && v.length >= 16 ? v : null;
}

@Injectable()
export class PassportServiceTokens {
  private cache = new Map<string, { token: string; until: number }>();
  private tokenEndpoint?: { issuer: string; url: string };

  private async endpoint(): Promise<string> {
    const issuer = (cfg().passportServiceIssuer || cfg().oidcIssuer).replace(/\/$/, '');
    if (this.tokenEndpoint?.issuer === issuer) return this.tokenEndpoint.url;
    let url: string;
    try {
      const r = await fetch(`${issuer}/.well-known/openid-configuration`, { signal: AbortSignal.timeout(5000) });
      if (!r.ok) throw new Error(String(r.status));
      url = String(((await r.json()) as { token_endpoint?: string }).token_endpoint ?? '');
    } catch { throw new ServiceTokenError('IDP_UNREACHABLE'); }
    if (!url) throw new ServiceTokenError('IDP_UNREACHABLE');
    this.tokenEndpoint = { issuer, url };
    return url;
  }

  async token(resource: string, scopes: readonly string[]): Promise<string> {
    const key = `${resource}|${[...scopes].sort().join(' ')}`;
    const hit = this.cache.get(key);
    if (hit && hit.until > Date.now()) return hit.token;
    const c = cfg();
    const secret = resolveRef(c.passportServiceSecretRef);
    if (!secret) throw new ServiceTokenError('NOT_CONFIGURED');
    const url = await this.endpoint();
    let res: Response;
    try {
      res = await fetch(url, { method: 'POST', signal: AbortSignal.timeout(5000), headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: `Basic ${Buffer.from(`${encodeURIComponent(c.passportServiceClientId)}:${encodeURIComponent(secret)}`).toString('base64')}` }, body: new URLSearchParams({ grant_type: 'client_credentials', resource, scope: scopes.join(' ') }) });
    } catch { throw new ServiceTokenError('IDP_UNREACHABLE'); }
    if (!res.ok) throw new ServiceTokenError(res.status >= 500 ? 'IDP_UNREACHABLE' : 'TOKEN_REFUSED');
    const j = (await res.json()) as { access_token?: string; expires_in?: number };
    if (!j.access_token) throw new ServiceTokenError('TOKEN_REFUSED');
    this.cache.set(key, { token: j.access_token, until: Date.now() + Math.max(0, (Number(j.expires_in) || 300) - 60) * 1000 });
    return j.access_token;
  }
  /** Tests and key rotation: forget cached tokens and the discovered endpoint. */
  reset() { this.cache.clear(); this.tokenEndpoint = undefined; }
}
