import type { PortName } from '../../service-ports/service-ports-public';
import { PORT_DEFS } from './port-definitions';

/**
 * Per-port flags, ALL default OFF (in-process adapter stays the default). Environment flags, not control-plane catalogue entries: stage 4 keeps the shared
 * flag catalogue untouched; they map 1:1 to ops flags `separation.port.<name>.remote` when the control plane registers them.
 *   SEPARATION_PORT_<NAME>_REMOTE=true   this service calls the port over signed HTTP instead of in process (caller side)
 *   SEPARATION_PORT_<NAME>_SERVE=true    this service answers the port over signed HTTP (callee side)
 *   KIORLY_PORT_TRANSPORT=inprocess|http  (default inprocess) global switch: http makes every port this service does NOT own (and does not serve) go over signed HTTP; a
 *                                          per-port SEPARATION_PORT_<NAME>_REMOTE=true|false always wins. Any other value is a start-up error.
 * Peer address and secret (names only here; values come from the secret store, never from the repository):
 *   SEPARATION_PEER_<ZONE>_URL           base URL of the callee service (PROVIDER, MARKETPLACE, SHARED)
 *   SEPARATION_PORT_SECRET               pair secret shared by the two services (rotation: SEPARATION_PORT_SECRET_PREVIOUS is also accepted when verifying)
 *   SEPARATION_PORT_CALLER               this service's name in the signature key id (default: KIORLY_SERVICE_ROLE or "all")
 */
export type Env = Record<string, string | undefined>;
const envName = (port: PortName) => port.toUpperCase().replace(/-/g, '_');
const on = (v: string | undefined) => (v ?? '').trim().toLowerCase() === 'true';
export type PortTransportMode = 'inprocess' | 'http';
export function portTransportMode(env: Env = process.env): PortTransportMode {
  const v = (env.KIORLY_PORT_TRANSPORT ?? '').trim().toLowerCase();
  if (!v || v === 'inprocess') return 'inprocess';
  if (v === 'http') return 'http';
  throw new Error(`KIORLY_PORT_TRANSPORT must be inprocess or http (got "${v}")`); // fail closed: a typo never silently keeps or drops the remote seams
}
const OWN_ZONE: Record<string, string> = { provider: 'PROVIDER', marketplace: 'MARKETPLACE' };
const ownZone = (env: Env) => OWN_ZONE[(env.KIORLY_SERVICE_ROLE ?? '').trim().toLowerCase()];
/** Per-port flag wins ("true" or "false"); otherwise the global http mode applies to the ports this service neither owns nor serves. Default: in process. */
export const isPortRemote = (port: PortName, env: Env = process.env) => {
  const explicit = (env[`SEPARATION_PORT_${envName(port)}_REMOTE`] ?? '').trim().toLowerCase();
  if (explicit === 'true') return true;
  if (explicit === 'false') return false;
  if ((env.KIORLY_PORT_TRANSPORT ?? '').trim().toLowerCase() !== 'http') return false;
  return PORT_DEFS[port].callee !== ownZone(env) && !isPortServed(port, env);
};
/**
 * P12-02-4a: per-OP remote flags of the three new notify ops (design section 8.2). Each is unset = LOCAL by default and a start-up error on any value but `true` or `false`, so rolling back the
 * one-time-code op does not touch the others. They are independent of the port-level `SEPARATION_PORT_NOTIFY_REMOTE`, which keeps meaning `notify.send` only.
 */
export const OP_REMOTE_FLAGS: Record<string, string> = {
  'notify.sendDirect': 'SEPARATION_PORT_NOTIFY_SENDDIRECT_REMOTE', 'notify.sendSecure': 'SEPARATION_PORT_NOTIFY_SENDSECURE_REMOTE', 'notify.receiveInbound': 'SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_REMOTE',
};
function opFlag(name: string, env: Env): boolean {
  const v = (env[name] ?? '').trim().toLowerCase();
  if (v === '') return false;
  if (v === 'true') return true;
  if (v === 'false') return false;
  throw new Error(`${name} must be true or false`); // the value is never echoed
}
/** Per-op decision: the three new notify ops follow their own flag only; every other op keeps the port-level rule (`isPortRemote`). */
export const isOpRemote = (port: PortName, op: string, env: Env = process.env): boolean => {
  const flag = OP_REMOTE_FLAGS[`${port}.${op}`];
  return flag ? opFlag(flag, env) : isPortRemote(port, env);
};
/** Owner-side per-op serve flags of the three new notify ops: unset = NOT served (the registry answers 501 PORT_OP_NOT_WIRED); any value but true/false is a start-up error. */
export const OP_SERVE_FLAGS: Record<string, string> = {
  'notify.sendDirect': 'SEPARATION_PORT_NOTIFY_SENDDIRECT_SERVE', 'notify.sendSecure': 'SEPARATION_PORT_NOTIFY_SENDSECURE_SERVE', 'notify.receiveInbound': 'SEPARATION_PORT_NOTIFY_RECEIVEINBOUND_SERVE',
};
export const isOpServed = (port: PortName, op: string, env: Env = process.env): boolean => {
  const flag = OP_SERVE_FLAGS[`${port}.${op}`];
  return flag ? opFlag(flag, env) : false;
};
export const isPortServed = (port: PortName, env: Env = process.env) => on(env[`SEPARATION_PORT_${envName(port)}_SERVE`]);
export const peerUrl = (zone: string, env: Env = process.env) => (env[`SEPARATION_PEER_${zone}_URL`] ?? '').trim().replace(/\/$/, '') || undefined;
export const portSecrets = (env: Env = process.env) => [env.SEPARATION_PORT_SECRET, env.SEPARATION_PORT_SECRET_PREVIOUS].map((s) => (s ?? '').trim()).filter((s) => s.length >= 32);
/** Optional caller allow-list of a SERVING process (SEPARATION_PORT_ALLOWED_CALLERS, comma separated, e.g. `marketplace`). Unset or empty keeps today's behaviour (any holder of the pair secret); set, a signed call from any other caller name is refused with 403 CALLER_NOT_ALLOWED. */
export const allowedCallers = (env: Env = process.env): string[] => (env.SEPARATION_PORT_ALLOWED_CALLERS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
export const callerName = (env: Env = process.env) => (env.SEPARATION_PORT_CALLER ?? env.KIORLY_SERVICE_ROLE ?? 'all').trim() || 'all';
/**
 * Q-807 caller authorization: per-operation caller scope. `SEPARATION_PORT_OP_ALLOWED_CALLERS` is a JSON object mapping "<port>.<op>" to a list of caller
 * names (names only, never secrets), e.g. `{"patient-identity.offboardingRevokeAccess":["marketplace"]}`. An op without a key has no per-op scope; an
 * entry for a non-scoped op restricts that op to the intersection with the global allow-list (an empty entry allows nobody). Malformed configuration is a
 * start-up error and a 403 at request time (fail closed); messages name the variable and key only, never a value.
 */
export const OP_ALLOWED_CALLERS_FLAG = 'SEPARATION_PORT_OP_ALLOWED_CALLERS';
/**
 * Ops whose caller scope is MANDATORY: while the port is served, the process must configure a non-empty global `SEPARATION_PORT_ALLOWED_CALLERS` AND a
 * non-empty per-op entry below, and the verified caller must be on both lists. Used for the account-lockout lever
 * `patient-identity.offboardingRevokeAccess` (Q-807 / S2) so an empty or missing allow-list can never open the revoke op to every holder of the pair
 * secret. Other ops keep the existing optional allow-list behaviour.
 */
export const CALLER_SCOPED_OPS: Readonly<Record<string, readonly string[]>> = Object.freeze({ 'patient-identity': Object.freeze(['offboardingRevokeAccess']) });
const parseOpAllowedCallers = (env: Env): Record<string, string[]> => {
  const raw = (env[OP_ALLOWED_CALLERS_FLAG] ?? '').trim();
  if (!raw) return {};
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error(`${OP_ALLOWED_CALLERS_FLAG} must be a JSON object {"<port>.<op>": ["caller", ...]}`); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error(`${OP_ALLOWED_CALLERS_FLAG} must be a JSON object {"<port>.<op>": ["caller", ...]}`);
  const out: Record<string, string[]> = {};
  for (const [key, v] of Object.entries(parsed as Record<string, unknown>)) {
    const dot = key.indexOf('.');
    const port = dot > 0 ? key.slice(0, dot) : '';
    const op = dot > 0 ? key.slice(dot + 1) : '';
    const def = Object.prototype.hasOwnProperty.call(PORT_DEFS, port) ? PORT_DEFS[port as PortName] : undefined;
    if (!def || !Object.prototype.hasOwnProperty.call(def.ops, op)) throw new Error(`${OP_ALLOWED_CALLERS_FLAG} key "${key}" is not a known "<port>.<op>"`);
    if (!Array.isArray(v) || !v.every((s) => typeof s === 'string' && s.trim().length > 0)) throw new Error(`${OP_ALLOWED_CALLERS_FLAG} entry "${key}" must be an array of non-empty caller names`);
    out[key] = v.map((s) => (s as string).trim());
  }
  return out;
};
/** Per-operation caller allow-list from `SEPARATION_PORT_OP_ALLOWED_CALLERS`: null when the op has no entry; [] when its entry is empty (allows nobody); throws on malformed configuration. */
export const opAllowedCallers = (port: PortName, op: string, env: Env = process.env): string[] | null => parseOpAllowedCallers(env)[`${port}.${op}`] ?? null;
/**
 * Caller decision of the port server for one verified caller and op. Scoped ops (CALLER_SCOPED_OPS) fail closed: both the global allow-list and a
 * non-empty per-op entry are required and the caller must be on both. Every other op keeps today's rule (an unset/empty global list accepts any holder
 * of the pair secret; a set list restricts to its callers) and, when it has a per-op entry, is restricted to the intersection (an empty entry allows
 * nobody). Throws on malformed `SEPARATION_PORT_OP_ALLOWED_CALLERS`; the port server maps that to 403 CALLER_NOT_ALLOWED.
 */
export function callerAllowedForOp(port: PortName, op: string, caller: string, env: Env = process.env): boolean {
  const global = allowedCallers(env);
  const perOp = opAllowedCallers(port, op, env);
  const scoped = (CALLER_SCOPED_OPS[port] ?? []).includes(op);
  const allowedByGlobal = scoped ? global.length > 0 && global.includes(caller) : !global.length || global.includes(caller);
  if (!allowedByGlobal) return false;
  if (scoped) return perOp !== null && perOp.length > 0 && perOp.includes(caller);
  return perOp === null || perOp.includes(caller);
}
/**
 * Start-up check of the caller policy (fail closed; called from `assertPortTransportConfig`): the op map is validated whenever it is set, and every
 * scoped op on a SERVED port requires a non-empty global allow-list, a non-empty per-op entry and at least one caller on both lists. Throws one error
 * naming the settings only, never their values.
 */
export function assertPortCallerPolicy(env: Env = process.env): void {
  const map = parseOpAllowedCallers(env);
  const global = allowedCallers(env);
  for (const [port, ops] of Object.entries(CALLER_SCOPED_OPS)) {
    if (!isPortServed(port as PortName, env)) continue;
    const missing: string[] = [];
    if (!global.length) missing.push('SEPARATION_PORT_ALLOWED_CALLERS (non-empty caller allow-list)');
    for (const op of ops) {
      const list = map[`${port}.${op}`];
      if (!list || !list.length) missing.push(`${OP_ALLOWED_CALLERS_FLAG} entry "${port}.${op}" (non-empty caller list)`);
      else if (global.length && !list.some((c) => global.includes(c))) missing.push(`${OP_ALLOWED_CALLERS_FLAG} entry "${port}.${op}" shares no caller with SEPARATION_PORT_ALLOWED_CALLERS`);
    }
    if (missing.length) throw new Error(`${port} is served but its caller scope is not configured: ${missing.join(', ')}`);
  }
}

/**
 * Start-up check of a service (fail closed): the transport value is valid, and every port that will go over HTTP has a peer URL for its callee zone, and the pair
 * secret exists (a secret reference resolved into SEPARATION_PORT_SECRET by the secret store; shorter than 32 characters counts as missing). Returns the list of
 * remote ports. Throws one error naming the missing settings, never their values. The monolith (role all) with the http mode is refused: it has no peers.
 */
export function assertPortTransportConfig(env: Env = process.env): PortName[] {
  assertPortCallerPolicy(env); // Q-807: caller policy of a serving process (op map validation + mandatory scope for scoped ops)
  const mode = portTransportMode(env);
  const names = Object.keys(PORT_DEFS) as PortName[];
  const remoteOps = Object.entries(OP_REMOTE_FLAGS).filter(([k, flag]) => opFlag(flag, env) && (k.split('.')[0] as string)); // also validates every op flag (a typo is a start-up error)
  const remote = names.filter((p) => isPortRemote(p, env) || remoteOps.some(([k]) => k.startsWith(`${p}.`)));
  if (mode === 'http' && !ownZone(env)) throw new Error('KIORLY_PORT_TRANSPORT=http needs KIORLY_SERVICE_ROLE=marketplace|provider: the monolith has no peer service');
  if (!remote.length) return [];
  const missing: string[] = [];
  for (const zone of new Set(remote.map((p) => PORT_DEFS[p].callee))) if (!peerUrl(zone, env)) missing.push(`SEPARATION_PEER_${zone}_URL`);
  if (!portSecrets(env).length) missing.push('SEPARATION_PORT_SECRET (secret reference, 32+ characters)');
  if (missing.length) throw new Error(`remote ports (${remote.join(', ')}) are on but not configured: ${missing.join(', ')}`);
  return remote;
}

/** P12-02-6 (design revision 5 section 3.4): the WhatsApp conversation cycle is all-or-nothing. */
export const WA_CONVERSATION_REMOTE_FLAG = 'WA_CONVERSATION_REMOTE';
/**
 * Boot assertion of the one-cycle flag `WA_CONVERSATION_REMOTE`: it covers the three conversational purposes through `notify.sendDirect`,
 * feeder (a) through `notify.receiveInbound` and feeder (b) the relay receiver together with the three conversational purposes. With the flag
 * OFF all of it is LOCAL. A remote `receiveInbound` without the flag would let the owner relay inbound to a Marketplace that has no receiver;
 * the flag without both ops remote would mix a remote inbound row with local replies (closed 24 h window). `sendDirect` remote alone stays
 * valid for the non-conversational -5a/-5d sites. Returns the boolean value of the flag. Any value but `true`/`false` is a start-up error.
 */
export function assertWaConversationRemote(env: Env = process.env): boolean {
  const wa = opFlag(WA_CONVERSATION_REMOTE_FLAG, env);
  const receive = opFlag(OP_REMOTE_FLAGS['notify.receiveInbound'], env);
  const sendDirect = opFlag(OP_REMOTE_FLAGS['notify.sendDirect'], env);
  if (wa && !receive) throw new Error(`${WA_CONVERSATION_REMOTE_FLAG}=true needs ${OP_REMOTE_FLAGS['notify.receiveInbound']}=true`);
  if (wa && !sendDirect) throw new Error(`${WA_CONVERSATION_REMOTE_FLAG}=true needs ${OP_REMOTE_FLAGS['notify.sendDirect']}=true`);
  if (receive && !wa) throw new Error(`${OP_REMOTE_FLAGS['notify.receiveInbound']}=true needs ${WA_CONVERSATION_REMOTE_FLAG}=true`);
  return wa;
}
