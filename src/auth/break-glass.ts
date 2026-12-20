/**
 * Break Glass vs standing platform governance (Control Center master prompt §9–§10). Pure helpers, no Nest / Prisma imports.
 *
 * Two different privileges are both called "break-glass" in older docs; this module keeps them apart:
 *
 * 1. Standing governance: the `platform_owner` seat (legacy compat alias `super_admin`). It is held permanently by the one or two named
 *    people on the founder-approved holder list (Passport seat, MFA-enrolled) and is the only role that crosses the Global, Marketplace and
 *    Business workspaces. Holding the seat is not an emergency, but every exercise of it on an administrative surface is a break-glass use:
 *    audited (`internal.break_glass_used`), logged for alerting, and optionally gated by a fresh MFA step-up. Day-to-day work belongs to the
 *    product supers and department roles, never to this seat.
 * 2. Emergency elevation: a time-boxed `ControlCenterJitGrant` that adds allow-listed roles to an existing workforce member. The write paths
 *    (grant / request → approve → activate) validate it; the guard re-validates every grant on every request with `elevatingRolesOf`, so a
 *    row that is expired, revoked, self-granted, unjustified or carries an ineligible role never elevates, whichever path wrote it. Each use
 *    on an administrative surface is audited (`internal.jit_elevation_used`).
 */
import { isAdministrativeSurface } from './admin-route-classification';
import { internalRole, isPlatformOwner } from './internal-roles';

export const STANDING_BREAK_GLASS_ROLES = ['platform_owner', 'super_admin'] as const;
export const LEGACY_BREAK_GLASS_ALIAS = 'super_admin';

/** Roles an emergency elevation may never add, whatever a write path's allow-list says. */
export const NEVER_ELEVATABLE_ROLES: readonly string[] = [...STANDING_BREAK_GLASS_ROLES];

/**
 * Roles an emergency elevation may add at use time — shared with write-time PAM via `common/jit-allow-roles` (R-09).
 * R-01 × R-09: product supers only; legacy broad seats never elevate even if a stale grant row still lists them.
 */
export { JIT_ALLOW_ROLES } from '../common/jit-allow-roles';
import { JIT_ALLOW_ROLES } from '../common/jit-allow-roles';

/** Use-time floor for a grant's justification; the oldest write path (direct P1 grant) accepts 3 characters, PAM requests need 10. */
export const ELEVATION_REASON_MIN = 3;

export const isStandingBreakGlass = (tokenRoles: readonly string[]): boolean => isPlatformOwner(tokenRoles);
export const usesLegacyBreakGlassAlias = (tokenRoles: readonly string[]): boolean => tokenRoles.includes(LEGACY_BREAK_GLASS_ALIAS);

/**
 * Only a token that already carries an internal Control Center role can pick up an emergency elevation. Patient, clinician and partner
 * tokens never pay the per-request grant lookup, and a grant issued to a non-workforce subject never applies (fail closed).
 */
export const mayCarryElevation = (tokenRoles: readonly string[]): boolean => tokenRoles.some((r) => internalRole(r) !== undefined);

/** An elevation may only add JIT allow-listed product-super roles — never standing break-glass, legacy broad, patient or clinical. */
export const isElevatableRole = (role: string): boolean =>
  (JIT_ALLOW_ROLES as readonly string[]).includes(role) && !NEVER_ELEVATABLE_ROLES.includes(role);

export interface GrantWindow { expiresAt: Date; revokedAt: Date | null }

/** Server-side truth for whether a grant is inside its window; the client never decides. */
export const isLiveGrant = (g: GrantWindow, now: Date = new Date()): boolean =>
  g.revokedAt === null && g.expiresAt.getTime() > now.getTime();

export interface ElevationGrantRow extends GrantWindow {
  granteeSub: string;
  grantedBy: string;
  grantedRoles: readonly string[];
  reason: string;
}

export type ElevationRejection = 'NOT_LIVE' | 'SELF_GRANTED' | 'NO_JUSTIFICATION' | 'INELIGIBLE_ROLE';

/**
 * Use-time policy for one grant row. Returns the roles it may add for this request plus why anything was dropped.
 * - outside its window (expired / revoked) → nothing
 * - granted by the grantee (no second person) → nothing
 * - no written justification → nothing
 * - roles outside the elevatable set are dropped individually (the rest still apply)
 */
export function elevatingRolesOf(row: ElevationGrantRow, now: Date = new Date()): { roles: string[]; rejected: ElevationRejection[] } {
  if (!isLiveGrant(row, now)) return { roles: [], rejected: ['NOT_LIVE'] };
  if (!row.grantedBy || row.grantedBy === row.granteeSub) return { roles: [], rejected: ['SELF_GRANTED'] };
  if (row.reason.trim().length < ELEVATION_REASON_MIN) return { roles: [], rejected: ['NO_JUSTIFICATION'] };
  const roles = [...new Set(row.grantedRoles)].filter(isElevatableRole);
  return { roles, rejected: roles.length < new Set(row.grantedRoles).size ? ['INELIGIBLE_ROLE'] : [] };
}

export type PrivilegedUseKind = 'break_glass' | 'jit';

export interface PrivilegedUse {
  kind: PrivilegedUseKind;
  action: 'internal.break_glass_used' | 'internal.jit_elevation_used';
  mutating: boolean;
  legacyAlias: boolean;
}

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * Classifies an authorized request. Only administrative surfaces count; standing break-glass wins over JIT (a holder exercising the seat
 * is the stronger signal). `tokenRoles` are the roles signed into the token, before any JIT merge.
 */
export function privilegedUseOf(opts: {
  tokenRoles: readonly string[];
  jitGrantIds: readonly string[];
  method: string;
  routePath: string | undefined;
}): PrivilegedUse | null {
  if (!isAdministrativeSurface(opts.routePath)) return null;
  const mutating = !READ_METHODS.has(opts.method.toUpperCase());
  if (isStandingBreakGlass(opts.tokenRoles)) {
    return { kind: 'break_glass', action: 'internal.break_glass_used', mutating, legacyAlias: usesLegacyBreakGlassAlias(opts.tokenRoles) };
  }
  if (opts.jitGrantIds.length) return { kind: 'jit', action: 'internal.jit_elevation_used', mutating, legacyAlias: false };
  return null;
}

/**
 * Opt-in (`CONTROL_CENTER_BREAK_GLASS_STEP_UP=true`): every mutating break-glass use needs a fresh MFA step-up, not only `@StepUp` routes.
 * Off by default until every holder's MFA enrolment on the Cognito staff pool is verified; otherwise holders would be locked out.
 */
export function breakGlassStepUpEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return String(env.CONTROL_CENTER_BREAK_GLASS_STEP_UP ?? '').trim().toLowerCase() === 'true';
}

export const requiresBreakGlassStepUp = (use: PrivilegedUse | null, env: NodeJS.ProcessEnv = process.env): boolean =>
  !!use && use.kind === 'break_glass' && use.mutating && breakGlassStepUpEnforced(env);

/**
 * Bounds audit volume: every mutating privileged use is written; reads are written once per (kind, subject, session) per window per
 * process. Bounded map; the oldest entry is dropped first.
 */
export class PrivilegedUseLedger {
  private readonly seen = new Map<string, number>();
  constructor(readonly windowMs = 15 * 60_000, private readonly max = 5_000) {}

  shouldAudit(use: PrivilegedUse, sub: string, sid: string | undefined, nowMs = Date.now()): boolean {
    if (use.mutating) return true;
    const key = `${use.kind}:${sub}:${sid ?? ''}`;
    const last = this.seen.get(key);
    if (last !== undefined && nowMs - last < this.windowMs) return false;
    this.seen.delete(key);
    if (this.seen.size >= this.max) this.seen.delete(this.seen.keys().next().value as string);
    this.seen.set(key, nowMs);
    return true;
  }

  clear(): void { this.seen.clear(); }
}
