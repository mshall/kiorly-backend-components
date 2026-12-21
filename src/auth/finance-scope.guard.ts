import { CanActivate, ExecutionContext, Injectable } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthUser, IS_PUBLIC } from '../common/auth';
import { ApiError, forbidden } from '../common/errors';
import { financeDecisionForPrincipal } from './finance-scopes';
import { routeKeyOf } from './kiorly-roles';

/**
 * Financial permission scopes (finance-scopes.ts). Runs after JwtAuthGuard (registered after it in AuthModule) and only refuses: a finance route whose scope the token
 * does not hold answers `403 FORBIDDEN_FINANCE_SCOPE`. Non-finance and public routes pass untouched.
 * CC-SUP-004: decides on the same AuthUser.assignments as JwtAuthGuard — only roles whose seat is in force for the scope's
 * product and the request's authorized market count (JIT seats keep their grant scope; legacy seats stay governed compat).
 */
@Injectable()
export class FinanceScopeGuard implements CanActivate {
  constructor(private readonly reflector: Reflector) {}

  canActivate(ctx: ExecutionContext): boolean {
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;
    const routeKey = routeKeyOf(ctx.getClass(), ctx.getHandler());
    const req = ctx.switchToHttp().getRequest();
    const user = req.user as AuthUser | undefined;
    const d = financeDecisionForPrincipal(
      { roles: user?.roles ?? [], assignments: user?.assignments },
      routeKey,
      { market: (req as { authorizedMarket?: string }).authorizedMarket },
    );
    if (d.ok) return true;
    if (!user) throw new ApiError(401, 'UNAUTHENTICATED', 'Bearer token required');
    throw forbidden('FORBIDDEN_FINANCE_SCOPE', 'Insufficient financial permission scope', { financeScope: d.scope, access: d.access, path: d.path });
  }
}
