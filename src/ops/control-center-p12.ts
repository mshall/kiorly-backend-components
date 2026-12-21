/**
 * Control Center P1/P2 pure helpers (country ABAC shell, JIT elevation, commercial simulation).
 * Founder ask 12 Dec 2026: deliver P1 & P2 engineering depth without enabling live Pay/AI.
 *
 * P0 §7.1–7.2: when structured assignments exist, prefer `allowedMarketsForAssignments` from
 * ops-public / auth `scoped-role-assignments` (product×vertical bound — no Cartesian seats).
 * This file stays Nest-free so unit tests do not load auth-public's session façade.
 */

export const PILOT_MARKETS = ['EG'] as const;
export type PilotMarket = (typeof PILOT_MARKETS)[number];

/**
 * JIT may only add product-super roles (never patient, clinical, platform_owner, or legacy broad seats).
 * Shared with use-time `elevatingRolesOf` via `common/jit-allow-roles` (R-09) — not via auth internals.
 */
export { JIT_ALLOW_ROLES } from '../common/jit-allow-roles';
import { JIT_ALLOW_ROLES } from '../common/jit-allow-roles';

/**
 * Roles that may see the full *deployment-supported* market list (CONTROL_CENTER_MARKETS).
 * Everyone else is Egypt-only until scoped role assignments land in Passport/workforce DB.
 * Deployment availability ≠ administrator authorization (Control Center master prompt §8).
 */
export const GLOBAL_MARKET_GOVERNANCE_ROLES = ['platform_owner', 'super_admin'] as const;

/** Parse deployment-supported countries (env). Does not grant individuals access by itself. */
export function deploymentSupportedMarkets(env: NodeJS.ProcessEnv = process.env): string[] {
  const raw = (env.CONTROL_CENTER_MARKETS ?? 'EG').split(',').map((s) => s.trim().toUpperCase()).filter(Boolean);
  return raw.length ? [...new Set(raw)] : ['EG'];
}

/**
 * Administrator-authorized markets for the token's *flat* roles (legacy `kx_roles`).
 * - platform_owner / legacy super_admin → intersection with deployment-supported markets
 * - all other roles → EG only (pilot default; no Cartesian expansion from env)
 *
 * When Passport emits `kx_role_assignments`, callers must use `allowedMarketsForAssignments`
 * (and product/vertical-bound `marketsForProductVertical`) instead of this flat union.
 */
export function allowedMarketsForRoles(
  roles: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  const deployment = deploymentSupportedMarkets(env);
  const isGovernance = roles.some((r) => (GLOBAL_MARKET_GOVERNANCE_ROLES as readonly string[]).includes(r));
  if (isGovernance) return deployment;
  // Department / product-super seats: Egypt-only until explicit country assignments exist.
  return deployment.includes('EG') ? ['EG'] : [deployment[0] ?? 'EG'];
}

export function assertMarketAllowed(
  allowed: readonly string[],
  requested: string | undefined,
): { ok: true; market: string } | { ok: false; market: string; allowed: string[] } {
  // Missing requested country → evaluate as EG (pilot default). Never invent a broader country.
  const market = (requested ?? 'EG').trim().toUpperCase() || 'EG';
  if (!allowed.includes(market)) return { ok: false, market, allowed: [...allowed] };
  return { ok: true, market };
}

/**
 * When to run country ABAC on a request.
 * - Any non-empty market header → always (client claimed a country).
 * - Administrative surfaces → always, even with no header (missing ⇒ EG via assertMarketAllowed).
 * - Patient / public traffic with no header → skip (do not surprise non-admin clients).
 */
export function shouldEnforceCountryScope(opts: {
  marketHeader: string | undefined;
  administrative: boolean;
}): boolean {
  if (typeof opts.marketHeader === 'string' && opts.marketHeader.trim()) return true;
  return opts.administrative;
}

export function planJitRoles(requested: readonly string[]): { roles: string[] } | { invalid: string[] } {
  const roles = [...new Set(requested.map(String))];
  const invalid = roles.filter((r) => !(JIT_ALLOW_ROLES as readonly string[]).includes(r));
  if (invalid.length) return { invalid };
  if (!roles.length) return { invalid: ['(empty)'] };
  return { roles };
}

/**
 * JIT self-grant denial (OWASP A01 broken access control).
 * Break-glass holders may elevate someone else; nobody may JIT-elevate their own sub.
 */
export function assertNotSelfJitGrant(
  actorSub: string,
  granteeSub: string,
): { ok: true } | { ok: false; code: 'SELF_JIT'; message: string } {
  if (granteeSub === actorSub) {
    return { ok: false, code: 'SELF_JIT', message: 'You cannot JIT-elevate yourself' };
  }
  return { ok: true };
}

/**
 * Maker-checker for JIT approval / second-person activation (OWASP A01).
 * Approver must be neither the requester nor the grantee — pins self-approval denial for PAM and grant paths.
 */
export function assertJitSecondPerson(
  actorSub: string,
  makerSub: string,
  granteeSub: string,
): { ok: true } | { ok: false; code: 'SELF_APPROVAL' | 'SECOND_PERSON_REQUIRED'; message: string } {
  if (actorSub === granteeSub) {
    return { ok: false, code: 'SELF_APPROVAL', message: 'You cannot approve your own elevation' };
  }
  if (actorSub === makerSub) {
    return { ok: false, code: 'SECOND_PERSON_REQUIRED', message: 'A different person must approve this request' };
  }
  return { ok: true };
}

/** Dry-run commercial impact — never writes; labels are SIMULATED only. Delegates to Workstream D math. */
export {
  simulateCommercial,
  simulateSaas,
  simulateMarketplace,
  simulateEcosystem,
  freezeSimInput,
  type CommercialSimInput,
  type CommercialSimResult,
} from './control-center-commercial-sim';
