import { CanActivate, ExecutionContext, Injectable, Logger, Optional } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { AuthUser, IS_PUBLIC } from '../common/auth';
import { forbidden } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { routeKeyOf } from '../auth/auth-public';
import { emergencyGateDenial } from './control-center-emergency-gates';

/**
 * Finer Control Center emergency switches at real mutation boundaries (control-center-emergency-gates.ts).
 * Registered as APP_GUARD in OpsModule (after AuthModule's JwtAuthGuard + FinanceScopeGuard). Only refuses:
 * a gated route whose switch is off answers `403 FEATURE_DISABLED`; every other route passes untouched.
 * Fails closed without a user so guard ordering can never turn a freeze into a bypass.
 */
@Injectable()
export class ControlCenterEmergencyGuard implements CanActivate {
  private readonly log = new Logger('ControlCenterEmergency');

  constructor(
    private readonly reflector: Reflector,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    if (ctx.getType() !== 'http') return true;
    if (this.reflector.getAllAndOverride<boolean>(IS_PUBLIC, [ctx.getHandler(), ctx.getClass()])) return true;
    const routeKey = routeKeyOf(ctx.getClass(), ctx.getHandler());
    const denial = emergencyGateDenial(routeKey);
    if (!denial) return true;
    const user = ctx.switchToHttp().getRequest().user as AuthUser | undefined;
    const actor = user?.sub ?? 'anonymous';
    this.log.warn(`CONTROL_CENTER_EMERGENCY_REFUSED capability=${denial.capability} category=${denial.category} route="${denial.route}"`);
    await this.prisma?.auditLog
      .create({
        data: {
          actor: String(actor).slice(0, 128),
          action: 'internal.emergency_gate_refused',
          resource: 'control-center-emergency',
          resourceId: denial.route.slice(0, 128),
          metadata: { capability: denial.capability, category: denial.category, key: denial.key, route: denial.route },
        },
      })
      .catch(() => undefined);
    throw forbidden(denial.code, denial.message, {
      key: denial.key,
      scope: denial.scope,
      capability: denial.capability,
      category: denial.category,
      route: denial.route,
    });
  }
}
