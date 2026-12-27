import { CanActivate, ExecutionContext, Inject, Injectable, Logger, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthUser, IS_PUBLIC, ROLES_KEY, STEP_UP_ACR, STEP_UP_KEY, STEP_UP_MAX_AGE_S, isFreshStepUp } from '../common/auth';
import {
  canAccessWorkspace,
  hasBroadRole,
  hasForbiddenScopeMix,
  hasKiorlyScopedRole,
  internalRole,
  rolesSatisfyNeed,
  scopedAllows,
} from './internal-roles';
import { workspaceForApiRoute } from './control-center-workspaces';
import { classifyAdminRoute, isAdministrativeSurface, missingRouteKeyDenialPath } from './admin-route-classification';
import { auditAuthDenial } from './auth-denial-audit';
import { ApiError, forbidden } from '../common/errors';
import { AuthSessionService } from './auth-session.service';
import { TOKEN_VERIFIER, TokenVerifier } from './token-verifier';
import { AUTH_UNAVAILABLE_CODE, isAuthUnavailableError } from './auth-readiness';
import { hasKiorlyRole, kiorlyDecision, routeKeyOf } from './kiorly-roles';
import { mfaClaims } from './mfa-claims';
import { PrivilegedUse, PrivilegedUseLedger, elevatingRolesOf, isElevatableRole, mayCarryElevation, privilegedUseOf, requiresBreakGlassStepUp } from './break-glass';
import {
  breakGlassNotifyOutboxEnforced,
  privilegedNotifyOutboxEvent,
  privilegedSessionPolicy,
  requiresPrivilegedSessionCheck,
} from './privileged-access';
import { PrismaService } from '../prisma/prisma.service';
import { allowedMarketsForAssignmentsEnv } from './control-center-markets-env';
import { assertMarketAllowed, deploymentSupportedMarkets, shouldEnforceCountryScope } from './control-center-p12-core';
import { controlCenterEnabled } from './control-center-enablement';
import { isControlCenterKillSwitchPath } from './control-center-kill-switch-path';
import { grantAppliesTo, jitActiveGrantQuery, mayCarryJit, resolveActiveJitRoles } from './control-center-jit';
import { JIT_GRANT_READER, MAX_JIT_READER_GRANTS, type JitGrantReader, type JitGrantScope, type JitReaderGrant } from '../common/ports/jit-grant-port';
import {
  assignmentFromJitScope, effectiveRolesForClaimState, isFailClosedClaimState, resolveRoleAssignmentsDetailed,
  type RoleAssignment,
} from './assignments-public';

const isInternalRoleName = (role: string): boolean => !!internalRole(role);

@Injectable()
export class JwtAuthGuard implements CanActivate {
  private readonly logger = new Logger('ControlCenterBreakGlass');

  constructor(
    private readonly reflector: Reflector,
    @Inject(TOKEN_VERIFIER) private readonly verifier: TokenVerifier,
    private readonly sessions: AuthSessionService,
    @Optional() private readonly prisma?: PrismaService,
    @Optional() @Inject(JIT_GRANT_READER) private readonly jitReader?: JitGrantReader,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const targets = [ctx.getHandler(), ctx.getClass()];
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, targets)) return true;
    const req = ctx.switchToHttp().getRequest();
    const h = String(req.headers.authorization ?? '');
    if (!h.toLowerCase().startsWith('bearer ')) throw new ApiError(401, 'UNAUTHENTICATED', 'Bearer token required');
    let payload;
    try {
      payload = await this.verifier.verifyAccess(h.slice(7).trim());
    } catch (e) {
      // E2-T2: keys that cannot be trusted are a service condition (503), not a bad token (401); mapped before the 401 so a client keeps its session and retries.
      if (isAuthUnavailableError(e)) throw new ApiError(503, AUTH_UNAVAILABLE_CODE, 'Token verification is temporarily unavailable');
      throw new ApiError(401, 'INVALID_TOKEN', 'Invalid or expired token');
    }
    const flatRoles = Array.isArray(payload.kx_roles) ? (payload.kx_roles as unknown[]).filter((r): r is string => typeof r === 'string') : [];
    const deployment = deploymentSupportedMarkets();
    // CC-SUP-003: classify `kx_role_assignments` before JIT and every role check. Only an absent claim keeps flat kx_roles
    // (governed compatibility); EMPTY / INVALID / EXPIRED / REVOKED strip every internal role, and under STRUCTURED_VALID the
    // internal roles are exactly the seats in force — a flat kx_roles entry can never override a structured denial.
    const claim = resolveRoleAssignmentsDetailed({
      kxRoles: flatRoles,
      kxRoleAssignments: payload.kx_role_assignments,
      deploymentMarkets: deployment,
    });
    let roles = effectiveRolesForClaimState(flatRoles, claim);
    const tokenRoles = [...roles];
    const jitGrantIds: string[] = [];
    const jitExtras: RoleAssignment[] = [];
    const routeKey = routeKeyOf(ctx.getClass(), ctx.getHandler());
    const routePath = routeKey?.replace(/^(GET|POST|PUT|PATCH|DELETE)\s+/i, '');
    const rawRequestPath = String(req.route?.path ?? req.path ?? req.url ?? '');
    const workspace = workspaceForApiRoute(routePath);
    const kiorlyMarket = req.headers['x-kiorly-market'];
    const marketHdr = typeof kiorlyMarket === 'string' ? kiorlyMarket : undefined;
    const requestMarket = (typeof marketHdr === 'string' && marketHdr.trim() ? marketHdr : 'EG').trim().toUpperCase();
    // Control Center JIT (governed PAM + break-glass use-time policy):
    // resolveActiveJitRoles gates the lookup to internal principals and scopes ACTIVE grants to this route's workspace/market.
    // elevatingRolesOf then re-validates every grant at use time (live, not self-granted, justified, elevatable roles only).
    // Patient / clinician / partner traffic never queries the grant table. A lookup failure adds nothing.
    const requestScope: JitGrantScope = { workspace: workspace ?? null, market: typeof marketHdr === 'string' ? marketHdr : null };
    if (this.jitReader) {
      // A0G-06 P1b: port mode. The signed owner read replaces BOTH local controlCenterJitGrant queries. Any failure grants NOTHING: no local Prisma
      // fallback, no legacy role merge, no end-user 503. The reader answer is re-checked here (defence in depth for custom readers) and the resolved
      // grants feed the same seat/elevation construction as before, so every downstream check and audit stays untouched.
      const eligible = !!payload.sub && mayCarryJit(tokenRoles, isInternalRoleName) && mayCarryElevation(tokenRoles);
      if (eligible) {
        const sub = String(payload.sub);
        let items: readonly JitReaderGrant[] = [];
        try { items = await this.jitReader.activeGrantsFor(sub, requestScope); } catch { items = []; }
        const now = new Date();
        const allowed = new Set<string>();
        const seen = new Set<string>();
        const received: readonly JitReaderGrant[] = Array.isArray(items) ? items : [];
        for (const g of received.slice(0, MAX_JIT_READER_GRANTS)) {
          if (!g || typeof g !== 'object' || typeof g.id !== 'string' || !g.id || seen.has(g.id)) continue;
          seen.add(g.id);
          const until = typeof g.expiresAt === 'string' ? new Date(g.expiresAt) : null;
          if (!until || !Number.isFinite(until.getTime()) || until.getTime() <= now.getTime()) continue;
          if (!g.grantedBy || g.grantedBy === sub) continue;
          if (!grantAppliesTo(g, requestScope)) continue;
          const add = [...new Set((Array.isArray(g.roles) ? g.roles : []).filter((r): r is string => typeof r === 'string' && isElevatableRole(r)))];
          if (!add.length) continue;
          for (const r of add) {
            allowed.add(r);
            jitExtras.push(assignmentFromJitScope({
              role: r,
              product: g.scopeProduct ?? internalRole(r)?.productScope ?? 'global',
              market: g.scopeMarket ?? requestMarket,
              vertical: g.scopeVertical ?? null,
              orgId: g.scopeOrgId ?? null,
              effectiveUntil: new Date(g.expiresAt),
              grantedBy: g.grantedBy,
            }));
          }
          jitGrantIds.push(g.id);
        }
        if (allowed.size) roles = [...new Set([...roles, ...allowed])];
        else { jitGrantIds.length = 0; jitExtras.length = 0; }
      }
    } else {
      const prisma = this.prisma;
      if (prisma && payload.sub) {
        const jit = await resolveActiveJitRoles(
          String(payload.sub), tokenRoles, isInternalRoleName,
          (sub) => prisma.controlCenterJitGrant.findMany(jitActiveGrantQuery(sub)),
          { workspace: workspace ?? null, market: typeof marketHdr === 'string' ? marketHdr : null },
        );
        if (jit.length && mayCarryElevation(tokenRoles)) {
          try {
            const now = new Date();
            const grants = await prisma.controlCenterJitGrant.findMany({
              where: { granteeSub: String(payload.sub), status: 'ACTIVE', revokedAt: null, expiresAt: { gt: now } },
              select: {
                id: true, granteeSub: true, grantedBy: true, grantedRoles: true, reason: true,
                expiresAt: true, revokedAt: true,
                scopeProduct: true, scopeMarket: true, scopeVertical: true, scopeOrgId: true,
              },
              take: 20,
            });
            const allowed = new Set<string>();
            for (const g of grants) {
              const { roles: add, rejected } = elevatingRolesOf(g, now);
              if (rejected.length) this.logger.warn(JSON.stringify({ event: 'CONTROL_CENTER_JIT_GRANT_REFUSED', grantId: g.id, rejected }));
              if (!add.length) continue;
              const scoped = add.filter((r) => jit.includes(r));
              if (!scoped.length) continue;
              for (const r of scoped) {
                allowed.add(r);
                // CC-SUP-004: the JIT seat keeps the grant's own scope. A pre-PAM row without a market is pinned to the market
                // grantAppliesTo just matched (never '*'), and without a product to the role's own product.
                jitExtras.push(assignmentFromJitScope({
                  role: r,
                  product: g.scopeProduct ?? internalRole(r)?.productScope ?? 'global',
                  market: g.scopeMarket ?? requestMarket,
                  vertical: g.scopeVertical,
                  orgId: g.scopeOrgId,
                  effectiveUntil: g.expiresAt,
                  grantedBy: g.grantedBy,
                }));
              }
              jitGrantIds.push(g.id);
            }
            if (allowed.size) roles = [...new Set([...roles, ...allowed])];
            else {
              jitGrantIds.length = 0;
              jitExtras.length = 0;
            }
          } catch {
            // mid-migrate / audit fields unavailable: keep PAM-scoped roles (already filtered to this workspace + market), skip
            // grant-id audit, and seat them on this request's market only so they never fall back to a broad synthesized seat.
            roles = [...new Set([...roles, ...jit])];
            jitExtras.length = 0;
            for (const r of jit) {
              jitExtras.push(assignmentFromJitScope({ role: r, product: internalRole(r)?.productScope ?? 'global', market: requestMarket }));
            }
          }
        }
      }
    }
    req.controlCenterElevation = { tokenRoles, jitGrantIds };
    // Legacy seats are synthesized from the pre-JIT token roles (inside resolveRoleAssignmentsDetailed), so a JIT role is
    // represented only by its scoped JIT seat — never flattened into an unrestricted synthesized seat.
    const assignments: RoleAssignment[] = claim.state === 'LEGACY_ABSENT' || claim.state === 'STRUCTURED_VALID'
      ? [...claim.assignments, ...jitExtras]
      : claim.assignments;
    const user: AuthUser = {
      sub: String(payload.sub),
      roles,
      assignments,
      assignmentsFromClaim: claim.state !== 'LEGACY_ABSENT',
      phone: payload.phone_number as string | undefined,
      email: typeof payload.email === 'string' ? payload.email : undefined,
      emailVerified: payload.email_verified === true, // GRW-P4-C: only an explicit true claim; Passport issues it only after the person verified the address with a code (gap closure; the web and app request the email scope)
      name: payload.name as string | undefined,
      locale: payload.locale as string | undefined,
      sid: (payload.sid as string | undefined) ?? undefined,
      clientId: (payload.azp as string | undefined) ?? (payload.client_id as string | undefined),
      ...mfaClaims(payload),
      authTime: typeof payload.auth_time === 'number' ? payload.auth_time : undefined,
      assignmentClaimState: claim.state,
    };
    if (user.sid) {
      if (await this.sessions.isRevoked(user.sid)) throw new ApiError(401, 'SESSION_REVOKED', 'Session has been signed out');
      // SEC-05: privileged idle / max-age — opt-in (`CONTROL_CENTER_PRIVILEGED_SESSION_ENFORCE=true`). Default off = BLOCKED_FOUNDER (Cognito UAT).
      const sessPolicy = privilegedSessionPolicy();
      if (sessPolicy.enforced && requiresPrivilegedSessionCheck({ tokenRoles, jitGrantIds })) {
        const live = await this.sessions.privilegedLiveness(user.sid, sessPolicy);
        if (live === 'idle') throw new ApiError(401, 'SESSION_IDLE', 'Privileged session idle timeout');
        if (live === 'max_age') throw new ApiError(401, 'SESSION_EXPIRED', 'Privileged session max age exceeded');
        if (live === 'revoked') throw new ApiError(401, 'SESSION_REVOKED', 'Session has been signed out');
      }
      await this.sessions.touch(user.sub, user.sid, { clientId: user.clientId, device: String(req.headers['user-agent'] ?? '').slice(0, 200), ip: req.ip });
    }
    req.user = user;
    const need = this.reflector.getAllAndOverride<string[] | undefined>(ROLES_KEY, targets);
    const adminPath = isAdministrativeSurface(routePath) || isAdministrativeSurface(rawRequestPath.replace(/^\/api\/v1\/?/, '').split('?')[0] ?? '');
    // CC-SUP-003: a structured claim that is empty, malformed, or has no seat in force never reaches an administrative surface.
    if (isFailClosedClaimState(claim.state) && adminPath) {
      await auditAuthDenial(this.prisma, {
        actor: user.sub, code: 'FORBIDDEN_ASSIGNMENT_CLAIM', path: routePath ?? rawRequestPath, roles: flatRoles,
        detail: { claimState: claim.state, claimError: claim.error ?? null },
      });
      throw forbidden('FORBIDDEN_ASSIGNMENT_CLAIM', 'Control Center role assignments are empty, invalid, expired or revoked (fail closed)', {
        claimState: claim.state,
      });
    }
    // Country ABAC: deployment-supported markets ≠ seat authorization.
    // R-06: always evaluate via allowedMarketsForAssignmentsEnv(user.assignments) — never a
    // product×country Cartesian expansion beyond the seat tuples. Absent claim ⇒ synthesized EG seats.
    // Client headers never expand authority.
    // Administrative surfaces always evaluate country (missing header ⇒ EG); patient traffic only when a header is sent.
    if (shouldEnforceCountryScope({ marketHeader: typeof marketHdr === 'string' ? marketHdr : undefined, administrative: adminPath })) {
      const allowedMarkets = allowedMarketsForAssignmentsEnv(assignments);
      const check = assertMarketAllowed(allowedMarkets, typeof marketHdr === 'string' ? marketHdr : undefined);
      if (!check.ok) {
        await auditAuthDenial(this.prisma, {
          actor: user.sub, code: 'FORBIDDEN_COUNTRY', roles,
          detail: { market: check.market, allowed: check.allowed, claimState: claim.state },
        });
        throw forbidden('FORBIDDEN_COUNTRY', 'Control Center market scope does not allow this country', {
          market: check.market,
          allowed: check.allowed,
        });
      }
      (req as { authorizedMarket?: string }).authorizedMarket = check.market;
    }
    // Emergency kill switch: CONTROL_CENTER_ENABLED=false disables admin/internal/* (me stays up so the shell can show disabled).
    if (isControlCenterKillSwitchPath(routePath) && !controlCenterEnabled()) {
      throw forbidden('FEATURE_DISABLED', 'Control Center is disabled by CONTROL_CENTER_ENABLED=false', { key: 'CONTROL_CENTER_ENABLED', scope: 'env' });
    }
    // Control Center: never mix marketplace-family and Business-family roles without break-glass (extends ADR-062).
    if (hasForbiddenScopeMix(roles)) {
      await auditAuthDenial(this.prisma, { actor: user.sub, code: 'FORBIDDEN_MIXED_ROLES', path: routePath, roles });
      throw forbidden('FORBIDDEN_MIXED_ROLES', 'A sign-in may hold Marketplace roles or Kiorly for Business roles, never both', { required: need ?? [] });
    }
    // Kiorly-only roles (ADR-062): deny by default. The explicit allow-list REPLACES the @Roles check for them (a route with no @Roles is refused too), and a token that
    // mixes a Kiorly role with any other role is refused everywhere.
    if (hasKiorlyRole(roles)) {
      const d = kiorlyDecision(roles, routeKey);
      if (d.ok) {
        const authorizing = roles.filter((r) => kiorlyDecision([r], routeKey).ok);
        await this.assertAuthorizingSeatMarket(user, authorizing, req, routePath);
        await this.assertWorkspace(user, authorizing.length ? authorizing : roles, routeKey, workspace, rawRequestPath, req, routePath);
        return this.stepUp(ctx, user);
      }
      if (d.reason === 'MIXED') {
        await auditAuthDenial(this.prisma, { actor: user.sub, code: 'FORBIDDEN_MIXED_ROLES', path: routePath, roles });
        throw forbidden('FORBIDDEN_MIXED_ROLES', 'A sign-in may hold Marketplace roles or Kiorly for Business roles, never both', { required: need ?? [] });
      }
      await auditAuthDenial(this.prisma, { actor: user.sub, code: 'FORBIDDEN_ROLE', path: routePath, roles });
      throw forbidden('FORBIDDEN_ROLE', 'Insufficient role', { required: need ?? [] });
    }
    // Internal department roles (internal-roles.ts): DENY BY DEFAULT. A token holding only scoped roles reaches only their allow-list; one that also holds a broad role
    // (supers, ops_admin, finance, support, growth_admin) passes when either its @Roles check or the allow-list passes.
    if (hasKiorlyScopedRole(roles)) {
      const listed = scopedAllows(roles, routeKey);
      const byRoles = hasBroadRole(roles) && rolesSatisfyNeed(roles, need, workspace);
      if (!listed && !byRoles) {
        await auditAuthDenial(this.prisma, { actor: user.sub, code: 'FORBIDDEN_ROLE', path: routePath, roles });
        throw forbidden('FORBIDDEN_ROLE', 'Insufficient role', { required: need ?? [] });
      }
      const authorizing = roles.filter((r) => scopedAllows([r], routeKey) || (hasBroadRole([r]) && rolesSatisfyNeed([r], need, workspace)));
      await this.assertAuthorizingSeatMarket(user, authorizing, req, routePath);
      await this.assertWorkspace(user, authorizing.length ? authorizing : roles, routeKey, workspace, rawRequestPath, req, routePath);
      return this.stepUp(ctx, user);
    }
    if (need?.length && !rolesSatisfyNeed(roles, need, workspace)) {
      await auditAuthDenial(this.prisma, { actor: user.sub, code: 'FORBIDDEN_ROLE', path: routePath, roles });
      throw forbidden('FORBIDDEN_ROLE', 'Insufficient role', { required: need });
    }
    const authorizing = need?.length ? roles.filter((r) => rolesSatisfyNeed([r], need, workspace)) : roles;
    if (need?.length) await this.assertAuthorizingSeatMarket(user, authorizing, req, routePath);
    // A route authorized purely by a legacy @Roles role that is NOT an internal seat role (for example `dpo`) has no assignment of its own that could open a workspace,
    // so the one-assignment rule cannot apply to it: the workspace is then decided by the caller's other roles exactly as before (ops_admin + dpo keeps the DPO lookup).
    // If ANY authorizing role is a seat/internal role the strict rule stays: that role itself must open the workspace and cover the country.
    const seatless = authorizing.length > 0 && !authorizing.some(isInternalRoleName);
    await this.assertWorkspace(user, authorizing.length && !seatless ? authorizing : roles, routeKey, workspace, rawRequestPath, req, routePath);
    return this.stepUp(ctx, user);
  }

  /**
   * Assignment-preserving country check (recovery workstream D, 17 Dec 2026). The workspace gate is evaluated on the same authorizing roles (see the call sites). The early country check evaluates the UNION of every seat's countries, so a token holding
   * seat A (role X, country EG) and seat B (role Y, country SA) could call a route that only Y authorizes while asking for EG: Y's permission from seat B combined with
   * seat A's country. One assignment must authorize the whole operation, so once the role decision is made the requested market must also be covered by the seat(s)
   * of a role that itself authorizes this route. No authorizing role with a seat (non-internal roles, no structured seats) leaves the earlier check as the only one.
   */
  private async assertAuthorizingSeatMarket(user: AuthUser, authorizing: readonly string[], req: { authorizedMarket?: string }, routePath: string | undefined): Promise<void> {
    const market = req.authorizedMarket;
    if (!market) return; // country ABAC did not run for this request (non-administrative traffic without a market header)
    const seats = (user.assignments ?? []).filter((a) => authorizing.includes(a.role));
    if (!seats.length) return;
    const allowed = allowedMarketsForAssignmentsEnv(seats);
    if (allowed.includes(market)) return;
    await auditAuthDenial(this.prisma, {
      actor: user.sub, code: 'FORBIDDEN_COUNTRY', path: routePath, roles: user.roles,
      detail: { market, authorizingRoles: [...authorizing], allowedForAuthorizingSeats: allowed, reason: 'authorizing_seat_country_mismatch' },
    });
    throw forbidden('FORBIDDEN_COUNTRY', 'Control Center market scope does not allow this country', { market, allowed });
  }

  /**
   * Fail-closed admin classification + workspace isolation.
   * PUBLIC / SHARED skip workspace deny; unclassified administrative surfaces → 403.
   * Legacy broad roles remain gated by LEGACY_BROAD_WORKSPACE_EXCEPTION (env-killable).
   * Denials are audited (best-effort; never converts deny → allow).
   */
  private async assertWorkspace(
    user: AuthUser,
    roles: string[],
    routeKey: string | undefined,
    workspace: ReturnType<typeof workspaceForApiRoute>,
    rawRequestPath: string | undefined,
    req: { authorizedMarket?: string },
    marketPath: string | undefined,
  ): Promise<void> {
    const actor = user.sub;
    // Missing Nest route key: fail closed for administrative HTTP paths (R-02 residual).
    // Non-admin traffic (no admin/identity steward surface) may proceed — fitness CI still requires routeKeyOf on admin handlers.
    if (!routeKey) {
      const denied = missingRouteKeyDenialPath(rawRequestPath);
      if (denied) {
        await auditAuthDenial(this.prisma, { actor, code: 'FORBIDDEN_WORKSPACE', path: denied, roles });
        throw forbidden('FORBIDDEN_WORKSPACE', 'Administrative route lacks route key (fail closed)', { path: denied });
      }
      return;
    }
    const path = routeKey.replace(/^(GET|POST|PUT|PATCH|DELETE)\s+/i, '');
    const classified = classifyAdminRoute(path);
    if (!classified) {
      await auditAuthDenial(this.prisma, { actor, code: 'FORBIDDEN_WORKSPACE', path, roles });
      throw forbidden('FORBIDDEN_WORKSPACE', 'Administrative route is not classified (fail closed)', { path });
    }
    if (classified.class === 'PUBLIC' || classified.class === 'SHARED') return;
    const ws = classified.workspace ?? workspace ?? workspaceForApiRoute(path);
    if (!ws) {
      await auditAuthDenial(this.prisma, { actor, code: 'FORBIDDEN_WORKSPACE', path, roles, detail: { class: classified.class } });
      throw forbidden('FORBIDDEN_WORKSPACE', 'Administrative route lacks workspace binding', { path, class: classified.class });
    }
    // `roles` are the roles that authorize THIS route. Workspace access and the seat's country must come from the SAME role (one assignment authorizes the whole
    // operation): a role that authorizes the route but cannot open this workspace is not rescued by another role's workspace, and the country must be covered by
    // the seat(s) of the roles that do open it.
    const inWorkspace = roles.filter((r) => canAccessWorkspace([r], ws));
    if (!inWorkspace.length) {
      await auditAuthDenial(this.prisma, { actor, code: 'FORBIDDEN_WORKSPACE', path, roles, detail: { workspace: ws } });
      throw forbidden('FORBIDDEN_WORKSPACE', 'Insufficient Control Center workspace scope', { workspace: ws, path });
    }
    await this.assertAuthorizingSeatMarket(user, inWorkspace, req, marketPath);
  }

  /**
   * KA-10: money and legal actions need a fresh MFA step-up token from Passport (POST /api/step-up).
   * Every authorized request ends here, so this is also where break-glass / JIT use on administrative surfaces is audited.
   */
  private async stepUp(ctx: ExecutionContext, user: AuthUser): Promise<boolean> {
    const routeStepUp = this.reflector.getAllAndOverride<boolean>(STEP_UP_KEY, [ctx.getHandler(), ctx.getClass()]);
    const req = ctx.switchToHttp().getRequest();
    const use = this.privilegedUse(ctx, req);
    if ((routeStepUp || requiresBreakGlassStepUp(use)) && !isFreshStepUp(user)) {
      throw new ApiError(401, 'STEP_UP_REQUIRED', 'This action needs a fresh MFA step-up', { acr: STEP_UP_ACR, maxAgeSeconds: STEP_UP_MAX_AGE_S });
    }
    if (use) await this.auditPrivilegedUse(ctx, req, user, use);
    return true;
  }

  private privilegedUse(ctx: ExecutionContext, req: ElevatedRequest): PrivilegedUse | null {
    const elevation = req.controlCenterElevation;
    if (!elevation) return null;
    const path = routeKeyOf(ctx.getClass(), ctx.getHandler())?.replace(/^(GET|POST|PUT|PATCH|DELETE)\s+/i, '');
    return privilegedUseOf({
      tokenRoles: elevation.tokenRoles,
      jitGrantIds: elevation.jitGrantIds,
      method: String(req.method ?? 'GET'),
      routePath: path,
    });
  }

  private async auditPrivilegedUse(
    ctx: ExecutionContext,
    req: ElevatedRequest,
    user: AuthUser,
    use: PrivilegedUse,
  ): Promise<void> {
    if (!this.prisma || !PRIVILEGED_USES.shouldAudit(use, user.sub, user.sid)) return;
    const routeKey = routeKeyOf(ctx.getClass(), ctx.getHandler()) ?? null;
    const jitGrantIds = req.controlCenterElevation?.jitGrantIds ?? [];
    const metadata = {
      kind: use.kind, routeKey, method: String(req.method ?? 'GET').toUpperCase(), mutating: use.mutating,
      legacyAlias: use.legacyAlias, stepUpFresh: isFreshStepUp(user), jitGrantIds,
    };
    this.logger.warn(JSON.stringify({ event: use.kind === 'break_glass' ? 'CONTROL_CENTER_BREAK_GLASS_USED' : 'CONTROL_CENTER_JIT_ELEVATION_USED', actor: user.sub, ...metadata }));
    try {
      await this.prisma.auditLog.create({
        data: { actor: user.sub, action: use.action, resource: 'control-center', resourceId: jitGrantIds[0] ?? undefined, metadata: { roles: user.roles, ...metadata } as object },
      });
    } catch { /* audit table unavailable on a mid-migrate node; the structured log line above still carries the event */ }
    // SEC-05 security notification outbox: opt-in only (`CONTROL_CENTER_BREAK_GLASS_NOTIFY_OUTBOX=true`).
    // Default off — AuditLog + CONTROL_CENTER_*_USED log already notify; outbox on every privileged use
    // polluted SIMULATED / growth "writes no outbox" contracts. Payload builder stays FIXTURE_TESTED.
    if (!breakGlassNotifyOutboxEnforced()) return;
    try {
      const evt = privilegedNotifyOutboxEvent({
        kind: 'USED',
        useKind: use.kind,
        actorSub: user.sub,
        routeKey,
        method: metadata.method,
        mutating: use.mutating,
        grantId: jitGrantIds[0] ?? null,
        jitGrantIds,
        stepUpFresh: metadata.stepUpFresh,
        legacyAlias: use.legacyAlias,
      });
      await this.prisma.outboxEvent.create({
        data: {
          type: evt.type,
          aggregateType: evt.aggregateType,
          aggregateId: evt.aggregateId,
          target: evt.target,
          payload: evt.payload as object,
          dedupeKey: evt.dedupeKey,
        },
      });
    } catch { /* outbox unavailable / duplicate dedupe — structured log above still carries the security notification */ }
  }
}

const PRIVILEGED_USES = new PrivilegedUseLedger();
type ElevatedRequest = { method?: string; controlCenterElevation?: { tokenRoles: string[]; jitGrantIds: string[] } };
