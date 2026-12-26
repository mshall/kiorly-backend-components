import { Controller, Get, Module, Req } from '@nestjs/common';
import { APP_GUARD } from '@nestjs/core';
import { Public } from '../common/auth';
import { hasInternalHealthAccess } from '../common/internal-access';
import { ModulesContainer } from '@nestjs/core';
import { exclusionsOfContainer, roleOfContainer, selectRoots, ServiceRouteGuard, type ServiceRole } from './service-profile';

/**
 * GET /api/v1/health/service: what this process is (role, zone modules loaded, dependency-only foreign modules) and the state of the PEER service.
 * It is informational ONLY: `/health/ready` (database + flag definitions of THIS service) never reads it, so a dead peer never makes a service unready.
 * Peers are probed by the failure-drill script and the gateway, not by this process, so this endpoint cannot hang on a dead peer.
 */
@Controller('health')
export class ServiceHealthController {
  constructor(private readonly container: ModulesContainer) {}
  @Public() @Get('service')
  service(@Req() req: { headers?: Record<string, string | string[] | undefined>; socket?: { remoteAddress?: string } }) {
    const role: ServiceRole = roleOfContainer(this.container);
    const base = { status: 'ok', service: role, independentReadiness: true };
    if (!hasInternalHealthAccess(req)) return base;
    const exclusions = exclusionsOfContainer(this.container);
    const sel = selectRoots(role, undefined, undefined, exclusions);
    return {
      ...base,
      zoneModules: sel.own, sharedModules: sel.shared, dependencyOnlyRoots: sel.dependencyRoots.length, excludedRoots: sel.otherZone.length,
      ...(exclusions.length ? { unmountedRoots: exclusions.map((e) => ({ module: e.module, servedBy: e.servedBy })) } : {}), // present only when a service opted in, so the default body is unchanged
      note: 'ready/live depend on this service database only; the peer service is never consulted',
      peer: role === 'marketplace' ? 'provider' : role === 'provider' ? 'marketplace' : null,
    };
  }
}

@Module({ controllers: [ServiceHealthController], providers: [{ provide: APP_GUARD, useClass: ServiceRouteGuard }] })
export class ServiceHealthModule {}
