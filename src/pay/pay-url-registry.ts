/**
 * Central, server-managed, environment-aware registry of every URL a payment provider is told to call or redirect to (workstream A, 17 Dec 2026).
 *
 * Rules:
 *  - The base origins come from the server registry (`ENV_ORIGINS` in common/hosts.ts) keyed by KX_ENV, never from a request header, query or client body.
 *  - PUBLIC_BASE_URL / WEB_BASE_URL (deployment config) may only be one of the registered origins of the environment (canonical or temporary legacy alias),
 *    otherwise the configuration is reported as a problem and the canonical origin is used (a Test deployment can never hand a Production callback to a PSP, and the reverse).
 *  - DISPLAY (ops "copy webhook URL") always shows the canonical URL. OUTBOUND (what a checkout sends to a PSP) uses the canonical origin once it is known to route
 *    (API_CANONICAL_ROUTABLE=true, set after the DNS / certificate / ingress evidence exists) or when the deployment is already on it; until then it keeps the configured legacy alias.
 *  - Legacy and canonical hosts reach the SAME handler (the route is host-independent, no HTTP redirect, signature verification unchanged).
 * Pure functions: the environment is a parameter.
 */
import { ENV_ORIGINS, type EnvOriginSet } from '../common/hosts';

type Env = Record<string, string | undefined>;
export type CallbackKind = 'webhook' | 'return' | 'success' | 'failure' | 'cancel';
export type OriginKind = 'canonical' | 'legacy' | 'local' | 'unregistered' | 'unset';
const trimSlash = (s: string) => s.replace(/\/+$/, '');
const originOf = (u: string | undefined): string | null => { try { return u && u.trim() ? new URL(u.trim()).origin : null; } catch { return null; } };
const LOCAL_HOST = /^(localhost|127\.0\.0\.1|\[::1\]|.+\.localhost)$/;

export type RegistryEnvId = keyof typeof ENV_ORIGINS | 'local';
export function registryEnvId(env: Env = process.env): RegistryEnvId {
  const kx = (env.KX_ENV ?? '').trim().toLowerCase();
  return (kx in ENV_ORIGINS ? kx : 'local') as RegistryEnvId;
}

export interface OriginResolution {
  envId: RegistryEnvId;
  /** The canonical origin of this environment (null only for a local deployment). */
  canonical: string | null;
  legacy: string[];
  configured: string | null;
  configuredKind: OriginKind;
  /** Origin shown to operators and registered at the PSP. */
  display: string;
  /** Origin a checkout sends to the PSP right now. */
  outbound: string;
  /** Whether the canonical origin is evidenced as routable (flag from deployment, set after the DNS / certificate / ingress check). */
  canonicalRouting: 'ROUTABLE' | 'UNVERIFIED' | 'LOCAL';
  problems: string[];
}

function resolve(set: EnvOriginSet | null, configuredRaw: string | undefined, label: string, env: Env, routableFlag: boolean): OriginResolution {
  const envId = registryEnvId(env);
  const configured = originOf(configuredRaw);
  const problems: string[] = [];
  if (!set) {
    const o = configured ?? trimSlash((configuredRaw ?? '').trim());
    const host = (() => { try { return new URL(o).hostname; } catch { return ''; } })();
    return { envId, canonical: null, legacy: [], configured, configuredKind: !configured ? 'unset' : LOCAL_HOST.test(host) ? 'local' : 'unregistered', display: o, outbound: o, canonicalRouting: 'LOCAL', problems };
  }
  const legacy = [...set.legacy];
  const kind: OriginKind = !configured ? 'unset' : configured === set.canonical ? 'canonical' : legacy.includes(configured) ? 'legacy' : 'unregistered';
  if (kind === 'unregistered') problems.push(`${label} (${configured}) is not a registered origin of environment "${envId}"; the registered canonical origin is used instead`);
  if (kind === 'unset') problems.push(`${label} is not set for environment "${envId}"; the registered canonical origin is used`);
  if (kind === 'legacy') problems.push(`${label} still points to the legacy origin ${configured}; the canonical origin is ${set.canonical} (temporary compatibility, see Docs/recovery/requests/A.md)`);
  const routable = kind === 'canonical' || routableFlag;
  const outbound = kind === 'legacy' && !routable ? configured! : set.canonical;
  return { envId, canonical: set.canonical, legacy, configured, configuredKind: kind, display: set.canonical, outbound, canonicalRouting: routable ? 'ROUTABLE' : 'UNVERIFIED', problems };
}

export const apiOrigins = (env: Env = process.env): OriginResolution => {
  const id = registryEnvId(env);
  return resolve(id === 'local' ? null : ENV_ORIGINS[id].api, env.PUBLIC_BASE_URL ?? 'http://localhost:4000', 'PUBLIC_BASE_URL', env, (env.API_CANONICAL_ROUTABLE ?? '').trim().toLowerCase() === 'true');
};
export const webOrigins = (env: Env = process.env): OriginResolution => {
  const id = registryEnvId(env);
  return resolve(id === 'local' ? null : ENV_ORIGINS[id].web, env.WEB_BASE_URL ?? 'http://localhost:5180', 'WEB_BASE_URL', env, (env.WEB_CANONICAL_ROUTABLE ?? '').trim().toLowerCase() === 'true');
};

/** `/api/v1/pay/webhooks/<psp>`: the path is the contract; legacy and canonical hosts share it. */
export const webhookPath = (psp: string): string => `/api/v1/pay/webhooks/${encodeURIComponent(psp)}`;
const PATHS: Record<Exclude<CallbackKind, 'webhook'>, string> = { return: '/pay/return', success: '/pay/return', failure: '/pay/return', cancel: '/pay/return' };

export interface CallbackUrls { webhook: string; return: string; success: string; failure: string; cancel: string }
/** Outbound callback URLs for one payment (what the PSP receives). `paymentId` is encoded; nothing else is caller-controlled. */
export function callbackUrls(psp: string, paymentId: string, env: Env = process.env): CallbackUrls {
  const api = apiOrigins(env).outbound; const web = webOrigins(env).outbound;
  const q = (outcome?: string) => `?payment=${encodeURIComponent(paymentId)}${outcome ? `&outcome=${outcome}` : ''}`;
  return { webhook: `${api}${webhookPath(psp)}`, return: `${web}${PATHS.return}${q()}`, success: `${web}${PATHS.success}${q('success')}`, failure: `${web}${PATHS.failure}${q('failure')}`, cancel: `${web}${PATHS.cancel}${q('cancel')}` };
}
export const outboundWebhookUrl = (psp: string, env: Env = process.env): string => `${apiOrigins(env).outbound}${webhookPath(psp)}`;
export const outboundReturnUrl = (paymentId: string, env: Env = process.env): string => callbackUrls('_', paymentId, env).return;
export const outboundApiOrigin = (env: Env = process.env): string => apiOrigins(env).outbound;

/** What the ops screen shows and copies: always the canonical URL, plus the temporary aliases that reach the same handler. */
export function displayWebhook(psp: string, env: Env = process.env) {
  const o = apiOrigins(env);
  return { url: `${o.display}${webhookPath(psp)}`, legacyUrls: o.legacy.map((l) => `${l}${webhookPath(psp)}`), canonicalRouting: o.canonicalRouting, configuredOriginKind: o.configuredKind, problems: o.problems };
}

/**
 * A provider callback URL given by configuration (for example KASHIER_WEBHOOK_URL / KASHIER_REDIRECT_URL) is trusted only when it is https (or local http outside production)
 * and its origin is a registered origin of this environment. Returns the problem text or null.
 */
export function untrustedCallbackProblem(name: string, value: string | undefined, env: Env = process.env): string | null {
  if (!value || !value.trim()) return null;
  let u: URL; try { u = new URL(value.trim()); } catch { return `${name} is not a valid URL`; }
  if (u.username || u.password) return `${name} must not carry credentials`;
  const id = registryEnvId(env);
  if (id === 'local') return u.protocol === 'https:' || (u.protocol === 'http:' && LOCAL_HOST.test(u.hostname) && env.NODE_ENV !== 'production') ? null : `${name} must be https`;
  if (u.protocol !== 'https:') return `${name} must be https`;
  const reg = [ENV_ORIGINS[id].api, ENV_ORIGINS[id].web].flatMap((s) => [s.canonical, ...s.legacy]);
  return reg.includes(u.origin) ? null : `${name} (${u.origin}) is not a registered origin of environment "${id}" (Test and Production callbacks are never mixed)`;
}

/** Every origin any environment registers, tagged with its environment: used by the naming gate and tests. */
export function allRegisteredOrigins(): { env: string; side: 'api' | 'web'; origin: string; kind: 'canonical' | 'legacy' }[] {
  return (Object.entries(ENV_ORIGINS) as [string, { api: EnvOriginSet; web: EnvOriginSet }][]).flatMap(([env, v]) => (['api', 'web'] as const).flatMap((side) => [{ env, side, origin: v[side].canonical, kind: 'canonical' as const }, ...v[side].legacy.map((origin) => ({ env, side, origin, kind: 'legacy' as const }))]));
}
