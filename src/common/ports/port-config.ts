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
 * Start-up check of a service (fail closed): the transport value is valid, and every port that will go over HTTP has a peer URL for its callee zone, and the pair
 * secret exists (a secret reference resolved into SEPARATION_PORT_SECRET by the secret store; shorter than 32 characters counts as missing). Returns the list of
 * remote ports. Throws one error naming the missing settings, never their values. The monolith (role all) with the http mode is refused: it has no peers.
 */
export function assertPortTransportConfig(env: Env = process.env): PortName[] {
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
