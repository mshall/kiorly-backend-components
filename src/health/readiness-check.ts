import { AUTH_UNAVAILABLE_CODE, type AuthKeyReadiness } from '../auth/auth-public';

/**
 * E2-T2: optional extra readiness checks for the shared `HealthController`. A service provides `READINESS_CHECKS` (an array) in a global module;
 * absent or empty, `/health/ready` is byte-for-byte what it was (existing roles). A check that is down is NEVER a green answer: it throws, times out
 * or answers `ok:false`, and the controller turns any of those into 503 with a short upper-case code. No free text goes on the wire.
 */
export const READINESS_CHECKS = 'KX_READINESS_CHECKS';

export type ReadinessResult = { ok: true } | { ok: false; code: string };
export interface ReadinessCheck {
  /** Stable short name, shown only to internal callers. */
  name: string;
  check(): Promise<ReadinessResult> | ReadinessResult;
}
export type ReadinessOutcome =
  | { ok: true; results: Array<{ name: string; ok: boolean }> }
  | { ok: false; code: string; results: Array<{ name: string; ok: boolean }> };

const GENERIC = 'NOT_READY';
const CODE = /^[A-Z][A-Z0-9_]{2,39}$/;

/** Runs every check (never short-circuits, never throws). The first failing check in registration order decides the code. */
export async function runReadinessChecks(checks: readonly ReadinessCheck[], timeoutMs = 2_000): Promise<ReadinessOutcome> {
  const settled = await Promise.all(checks.map(async (c): Promise<{ name: string; ok: boolean; code?: string }> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const r = await Promise.race([
        Promise.resolve().then(() => c.check()),
        new Promise<never>((_, rej) => { timer = setTimeout(() => rej(new Error('timeout')), timeoutMs); }),
      ]);
      if (r && r.ok === true) return { name: c.name, ok: true };
      const code = r && r.ok === false && typeof r.code === 'string' && CODE.test(r.code) ? r.code : GENERIC;
      return { name: c.name, ok: false, code };
    } catch {
      return { name: c.name, ok: false, code: GENERIC };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }));
  const results = settled.map(({ name, ok }) => ({ name, ok }));
  const firstBad = settled.find((s) => !s.ok);
  return firstBad ? { ok: false, code: firstBad.code ?? GENERIC, results } : { ok: true, results };
}

/** Auth key readiness as a check: WARMING, DEGRADED and UNAVAILABLE are all "not ready"; only a recent good probe for every issuer is ready. */
export function authKeyReadinessCheck(readiness: AuthKeyReadiness): ReadinessCheck {
  return { name: 'auth-keys', check: () => (readiness.isReady() ? { ok: true } : { ok: false, code: AUTH_UNAVAILABLE_CODE }) };
}
