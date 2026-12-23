import { CanActivate, ExecutionContext, Inject, Injectable, Logger, Optional, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FlagsService } from './flags.service';
import { FLAG_DECISION_OVERLAY, type FlagDecisionOverlay, shadowCompare, snapshotMode } from './flag-decision-overlay';

export const REQUIRES_FLAG = 'kx:requires-flag';
/** OFF => 403 FEATURE_DISABLED {key, scope}. Market from `X-Kiorly-Market` (default EG). */
export const RequiresFlag = (key: string) => SetMetadata(REQUIRES_FLAG, key);

/**
 * Organisation of the caller, from trusted request state only (never a header): `req.orgId` set by tenant middleware, `req.user.orgId`,
 * else the single concrete org of the token's seats. Ambiguous or absent = undefined (org scope then does not apply, as before).
 */
export function requestOrgId(req: any): string | undefined {
  const direct = req?.orgId ?? req?.user?.orgId;
  if (typeof direct === 'string' && direct && direct !== '*') return direct;
  const orgs = new Set<string>();
  for (const a of (req?.user?.assignments ?? []) as Array<{ orgId?: unknown }>) {
    if (typeof a?.orgId === 'string' && a.orgId && a.orgId !== '*') orgs.add(a.orgId);
  }
  return orgs.size === 1 ? [...orgs][0] : undefined;
}

@Injectable()
export class FlagGuard implements CanActivate {
  private readonly log = new Logger('flag-shadow');
  constructor(
    private readonly reflector: Reflector,
    private readonly flags: FlagsService,
    @Optional() @Inject(FLAG_DECISION_OVERLAY) private readonly overlay?: FlagDecisionOverlay,
  ) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const key = this.reflector.getAllAndOverride<string | undefined>(REQUIRES_FLAG, [ctx.getHandler(), ctx.getClass()]);
    if (!key) return true;
    const req = ctx.switchToHttp().getRequest();
    const orgId = requestOrgId(req);
    const fctx = { market: String(req.headers['x-kiorly-market'] ?? 'EG'), ...(orgId ? { orgId } : {}) };
    // AH-B8 P3: shadow only. The local decision below is always the enforced one; the overlay is compared and counted, never obeyed.
    const shadow = this.overlay && snapshotMode() !== 'off' ? this.overlay : undefined;
    try {
      await this.flags.assertEnabled(key, fctx);
    } catch (e) {
      if (shadow && (e as { code?: unknown })?.code === 'FEATURE_DISABLED') shadowCompare(shadow, key, fctx, false, undefined, (m) => this.log.warn(m));
      throw e;
    }
    if (shadow) shadowCompare(shadow, key, fctx, true, undefined, (m) => this.log.warn(m));
    return true;
  }
}
