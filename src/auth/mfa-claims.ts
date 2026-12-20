import type { JWTPayload } from 'jose';
import { cfg } from '../common/config';

const strings = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined);

/**
 * Which factors the sign-in used. Cognito cannot set the standard `acr`/`amr`, so the privileged pool (MFA required for every sign-in) states them as
 * `kiorex:acr`/`kiorex:amr`. Those are read from that issuer's tokens only: any other pool could stamp the same names without having proved anything.
 */
export function mfaClaims(payload: JWTPayload): { acr?: string; amr?: string[] } {
  const privileged = cfg().oidcPrivilegedIssuer;
  if (privileged && payload.iss === privileged) {
    return { acr: typeof payload['kiorex:acr'] === 'string' ? payload['kiorex:acr'] : undefined, amr: strings(payload['kiorex:amr']) };
  }
  return { acr: typeof payload.acr === 'string' ? payload.acr : undefined, amr: strings(payload.amr) };
}
