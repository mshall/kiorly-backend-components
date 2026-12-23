import { CanActivate, ExecutionContext, Injectable, SetMetadata } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { FlagsService } from './flags.service';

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
  constructor(private readonly reflector: Reflector, private readonly flags: FlagsService) {}
  async canActivate(ctx: ExecutionContext): Promise<boolean> {
    const key = this.reflector.getAllAndOverride<string | undefined>(REQUIRES_FLAG, [ctx.getHandler(), ctx.getClass()]);
    if (!key) return true;
    const req = ctx.switchToHttp().getRequest();
    const orgId = requestOrgId(req);
    await this.flags.assertEnabled(key, { market: String(req.headers['x-kiorly-market'] ?? 'EG'), ...(orgId ? { orgId } : {}) });
    return true;
  }
}
