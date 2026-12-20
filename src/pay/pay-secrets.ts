import { Logger } from '@nestjs/common';
import { providerHost, secretStore } from '@kiorly/engines';
import { outboundFetch } from '../common/outbound-http';
import { boundStoreCredentials } from '../common/cloud-credentials';
import { PSP_SECRETS, secretEnvSegment, type PspName } from './psp-config';

/**
 * Kiorly Pay secret resolution on the shared cloud-neutral secret store (@kiorly/engines 0.11.1 `secretStore`; scenario J, G15; agreed with WS4 on 3 Dec 2026).
 *
 * Reference policy for payment secrets (stricter than the engine):
 *  - `secret:/kiorex/<env>/<purpose>`  the store the DEPLOYMENT binds (SECRET_STORE = aws-sm | huawei-csms | local), environment-pinned by SECRET_ENVIRONMENT;
 *  - `env:NAME`                        a variable the runtime injected (ECS task secrets, CCE secret volume): the transitional route while no store is bound;
 *  - a BARE path (`/kiorex/...`) is REFUSED (BAD_REF): nothing is ever read from a cloud store the configuration did not name, so there is no silent AWS fallback;
 *  - `aws-sm:` / `huawei-csms:` (cloud-pinned) are refused in payment code (cloud portability).
 * Values are fetched only through the resolver, cached with its TTL (rotation, expiry), handed to the vendor adapters through `paySecretEnv()`, and never logged.
 * Real mode is refused (fail closed) until every reference of every real-mode PSP resolves (`assertAll`).
 */
export type PayRefProblem = 'BARE_PATH' | 'CLOUD_PINNED' | 'INVALID';
export function payRefProblem(raw: unknown): PayRefProblem | null {
  if (typeof raw !== 'string') return 'INVALID';
  if (raw.startsWith('/')) return 'BARE_PATH';
  const r = secretStore.parseSecretRef(raw);
  if (!r) return 'INVALID';
  if (r.store === 'aws-sm' || r.store === 'huawei-csms') return 'CLOUD_PINNED';
  if (r.store === 'local' && process.env.NODE_ENV === 'production') return 'INVALID';
  return null;
}
export const isPayRef = (raw: unknown) => payRefProblem(raw) === null;

/** Is a store bound for this deployment? Without one, payment secrets are explicit `env:` references (never an implied cloud store). */
export const secretStoreBound = (env: NodeJS.ProcessEnv = process.env) => ['aws-sm', 'huawei-csms', 'local'].includes(String(env.SECRET_STORE ?? ''));

/** The reference of a catalogued payment secret: neutral `secret:` when a store is bound, explicit `env:` otherwise. */
export function payRefFor(spec: { purpose: string; env: string }, mode: 'sandbox' | 'live' | string = 'sandbox', env: NodeJS.ProcessEnv = process.env): string {
  return secretStoreBound(env) ? secretStore.neutralRef('kiorex', secretEnvSegment(mode, env), spec.purpose) : `env:${spec.env}`;
}

type Resolver = ReturnType<typeof secretStore.createSecretResolver>;
const log = new Logger('pay-secrets');
let resolver: Resolver | null = null;
let resolverFor: string | null = null;
/** Resolved values keyed by the variable name the vendor adapters read (current and, for webhook secrets during a rotation, previous). */
const current = new Map<string, string>();
const previous = new Map<string, string>();
/** Per PSP: did every one of its references resolve at the last load? (real-mode readiness gate) */
const ready = new Map<string, boolean>();
export const secretEvents: Array<{ type: string; ref: string; at: number }> = [];


/** The deployment's resolver (one per process and binding). Throws at boot when the binding is incomplete (fail closed). `env:` references resolve without a binding. */
export function paySecretResolver(env: NodeJS.ProcessEnv = process.env, deps: Partial<Parameters<typeof secretStore.createSecretResolver>[1]> = {}): Resolver {
  const key = `${env.SECRET_STORE ?? ''}|${env.SECRET_ENVIRONMENT ?? ''}`;
  if (resolver && resolverFor === key && !deps.transport) return resolver;
  const onEvent = (e: { type: string; ref: string }) => { if (e.type !== 'hit' && e.type !== 'miss') { secretEvents.push({ type: e.type, ref: e.ref, at: Date.now() }); if (secretEvents.length > 500) secretEvents.shift(); } };
  if (!secretStoreBound(env)) {
    // nothing bound: only `env:` references (explicit) can resolve; `secret:` answers NO_STORE
    resolver = new secretStore.SecretResolver([new secretStore.EnvStore(env)], { bound: 'aws-sm', productionClass: env.NODE_ENV === 'production', onEvent });
    // `bound` is required by the engine type; with no aws-sm store registered a `secret:` reference fails with NO_STORE, never reaches AWS
  } else {
    resolver = secretStore.createSecretResolver(secretStore.bindingFromEnv(env), {
      transport: deps.transport ?? providerHost.makeFetchTransport(outboundFetch), env,
      ...boundStoreCredentials(env), // workload credentials of the bound store come from the host wiring (common/cloud-credentials), never read here
      ...(deps.awsCredentials ? { awsCredentials: deps.awsCredentials } : {}), ...(deps.huaweiToken ? { huaweiToken: deps.huaweiToken } : {}),
      ...(deps.localSeed ? { localSeed: deps.localSeed } : {}),
    }, { ttlMs: 300_000, onEvent });
  }
  resolverFor = key;
  return resolver;
}
export function __resetPaySecrets() { resolver = null; resolverFor = null; current.clear(); previous.clear(); ready.clear(); secretEvents.length = 0; }
/** With a bound store a PSP is usable only after all its references resolved (fail closed). Without one, the explicit `env:` route and the existing configuration checks decide. */
/** Pilot and production are production-class: real provider calls there need a bound store (WS4 note, 3 Dec 2026); the explicit env: route is for local and test only. */
/** A production build that does not say which environment it is counts as production-class (fail closed): set SECRET_ENVIRONMENT=test for a test deployment. */
export const productionClassEnvironment = (env: NodeJS.ProcessEnv = process.env) => { const e = (env.SECRET_ENVIRONMENT ?? '').trim(); return ['pilot', 'prod'].includes(e) || (!e && env.NODE_ENV === 'production'); };
export const paySecretsReady = (psp: string, env: NodeJS.ProcessEnv = process.env) => (secretStoreBound(env) ? ready.get(psp) === true : !productionClassEnvironment(env));
/** For the readiness page: which store is bound, or why there is none (never a value). */
export const secretStoreStatus = (env: NodeJS.ProcessEnv = process.env) => ({ store: secretStoreBound(env) ? String(env.SECRET_STORE) : null, environment: env.SECRET_ENVIRONMENT ?? null, state: secretStoreBound(env) ? 'BOUND' : productionClassEnvironment(env) ? 'NO_STORE_BOUND_REAL_MODE_REFUSED' : 'NO_STORE_BOUND_ENV_ROUTE' });

/** The catalogued references of one PSP (and the shared payment secrets). */
export function paySecretSpecs(psp?: PspName) { return PSP_SECRETS.filter((s) => !psp || s.psp === psp || s.psp === 'all'); }

/**
 * Resolve the given PSPs' secrets through the resolver and make them available to the vendor adapters. Returns the readiness report (references and states only).
 * `strict`: any failure throws (real mode boot gate). Webhook HMAC secrets also load the previous version when the store exposes one (rotation window).
 */
export async function loadPaySecrets(psps: PspName[], o: { mode?: 'sandbox' | 'live'; strict?: boolean; env?: NodeJS.ProcessEnv; resolver?: Resolver } = {}) {
  const env = o.env ?? process.env; const r = o.resolver ?? paySecretResolver(env);
  const specs = [...new Map(psps.flatMap((p) => paySecretSpecs(p)).map((s) => [s.purpose, s])).values()];
  const refs = specs.map((s) => ({ s, ref: payRefFor(s, o.mode ?? 'sandbox', env) }));
  const report = await r.assertAll(refs.map((x) => x.ref));
  for (const { s, ref } of refs) {
    if (report.failures.some((f) => f.ref === ref)) continue;
    if (s.kind === 'hmac') { const hs = await r.resolveForVerification(ref); current.set(s.env, hs[0].reveal()); if (hs[1]) previous.set(s.env, hs[1].reveal()); else previous.delete(s.env); }
    else current.set(s.env, (await r.resolve(ref)).reveal());
  }
  for (const p of psps) ready.set(p, !paySecretSpecs(p).some((s) => report.failures.some((f) => f.ref === payRefFor(s, o.mode ?? 'sandbox', env))));
  if (!report.ok) { log.warn(`payment secrets not ready: ${report.failures.map((f) => `${f.ref}=${f.state}`).join(', ')}`); if (o.strict) throw new Error(`NEEDS_HUMAN: payment secrets not ready (${report.failures.map((f) => `${f.ref}=${f.state}`).join(', ')})`); }
  return report;
}

/** NEVER log or serialise the returned object: it is the process environment WITH the resolved secret values merged in (WS4 note).
 *  What the vendor adapters read: the process environment overlaid with the values resolved through the store. `previousVersion` gives the rotation-window secrets. */
export function paySecretEnv(o: { previousVersion?: boolean } = {}): NodeJS.ProcessEnv {
  const overlay: Record<string, string> = Object.fromEntries(current);
  if (o.previousVersion) for (const [k, v] of previous) overlay[k] = v;
  return { ...process.env, ...overlay };
}
export const hasPreviousWebhookSecrets = () => previous.size > 0;
