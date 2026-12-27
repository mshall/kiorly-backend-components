import { DynamicModule, Global, Module } from '@nestjs/common';
import { AUTH_READINESS, AuthKeyReadiness, AuthKeyWarmup, type AuthKeyWarmupOptions } from '../auth/auth-public';
import { READINESS_CHECKS, authKeyReadinessCheck, type ReadinessCheck } from './readiness-check';

export const AUTH_KEY_WARMUP = 'KX_AUTH_KEY_WARMUP';

export interface ReadinessModuleOptions {
  /** Turns on fail-closed auth readiness. `urls` come from `issuerJwksUrls(cfg())` in the composing service (this module reads no env). */
  auth?: Pick<AuthKeyWarmupOptions, 'urls' | 'fetchFn' | 'timeoutMs' | 'intervalMs' | 'jitter' | 'setIntervalFn' | 'clearIntervalFn'> & {
    /** Default 120 000 ms: eight probe intervals, so a few missed probes degrade readiness long before authentication is refused. */
    hardExpiryMs?: number;
    now?: () => number;
  };
  /** Extra checks after the auth check, for example the schema gate. */
  checks?: ReadinessCheck[];
}

/**
 * E2-T2 opt-in wiring (nothing imports it by default). Global so the shared `HealthController` and `AuthModule` find the providers without
 * changing their imports: `AUTH_READINESS` (consumed optionally by the token verifier provider), the warm-up (starts at module init and never blocks it) and
 * `READINESS_CHECKS`. Extra checks MUST be passed through `forRoot({ checks })`: a second provider of `READINESS_CHECKS` elsewhere would shadow this array and drop the auth check.
 */
@Global()
@Module({})
export class ReadinessModule {
  static forRoot(o: ReadinessModuleOptions = {}): DynamicModule {
    const providers: NonNullable<DynamicModule['providers']> = [];
    const exported: string[] = [READINESS_CHECKS];
    if (o.auth) {
      const a = o.auth;
      // The verifier records failures under exactly these names; any other name would record into the void.
      const bad = Object.keys(a.urls).filter((k) => k !== 'access' && k !== 'privileged');
      if (bad.length > 0 || !('access' in a.urls)) throw new Error('ReadinessModule.forRoot: auth.urls must have `access` and may have `privileged`, nothing else');
      providers.push(
        { provide: AUTH_READINESS, useFactory: () => new AuthKeyReadiness({ issuers: Object.keys(a.urls), hardExpiryMs: a.hardExpiryMs ?? 120_000, now: a.now ?? Date.now }) },
        { provide: AUTH_KEY_WARMUP, useFactory: (r: AuthKeyReadiness) => new AuthKeyWarmup({ readiness: r, urls: a.urls, fetchFn: a.fetchFn, timeoutMs: a.timeoutMs, intervalMs: a.intervalMs, jitter: a.jitter, setIntervalFn: a.setIntervalFn, clearIntervalFn: a.clearIntervalFn }), inject: [AUTH_READINESS] },
      );
      exported.push(AUTH_READINESS, AUTH_KEY_WARMUP);
    }
    providers.push({
      provide: READINESS_CHECKS,
      useFactory: (r?: AuthKeyReadiness): ReadinessCheck[] => [...(r ? [authKeyReadinessCheck(r)] : []), ...(o.checks ?? [])],
      inject: o.auth ? [AUTH_READINESS] : [],
    });
    return { module: ReadinessModule, providers, exports: exported };
  }
}
