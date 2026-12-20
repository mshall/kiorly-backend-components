import 'reflect-metadata';
import { CanActivate, ExecutionContext, Injectable, Module, NotFoundException, Type } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { ROOT_MODULE_ZONES, type Zone } from './module-zones.generated';
import { DEPENDENCY_ROOTS } from './service-dependencies.generated';

/**
 * Service roles (Docs/SERVICE_SEPARATION_DESIGN.md stage 4): the SAME apps/api code, composed three ways.
 *   all          the monolith (main.ts, the default; AppModule unchanged)
 *   marketplace  MARKETPLACE zone modules + SHARED platform modules (main-marketplace.ts)
 *   provider     PROVIDER zone modules + SHARED platform modules (main-provider.ts)
 * A zone module of the OTHER side that a kept module still imports through Nest (a measured R1/R3 coupling) is loaded as a DEPENDENCY ONLY: its
 * providers exist so the kept module can start, its controllers answer 404 ROUTE_NOT_SERVED_HERE. Nothing here edits AppModule.
 */
export type ServiceRole = 'all' | 'marketplace' | 'provider';
export const SERVICE_ROLES: readonly ServiceRole[] = ['all', 'marketplace', 'provider'];

export function resolveServiceRole(env: Record<string, string | undefined> = process.env): ServiceRole {
  const v = (env.KIORLY_SERVICE_ROLE ?? 'all').trim().toLowerCase();
  if (!(SERVICE_ROLES as readonly string[]).includes(v)) throw new Error(`KIORLY_SERVICE_ROLE must be one of ${SERVICE_ROLES.join(', ')} (got "${v}")`);
  return v as ServiceRole;
}

const ZONE_OF_ROLE: Record<Exclude<ServiceRole, 'all'>, Zone> = { marketplace: 'MARKETPLACE', provider: 'PROVIDER' };
const nestClass = (m: unknown): Function => ((m as { module?: Function })?.module ?? m) as Function;
/** A module class missing from the generated table is treated as SHARED (always loaded, never silently dropped); the unit suite fails when the table is stale. */
export const zoneOfRoot = (m: unknown): Zone => ROOT_MODULE_ZONES[nestClass(m).name]?.zone ?? 'SHARED';

/** The AppModule roots (metadata `imports`), in AppModule order: order matters for APP_GUARD (auth before flag guard). */
let appModule: Type<unknown> | undefined;
/** The composition root registers AppModule once (module code may not import root files); the monolith module stays untouched. */
export function useAppModule(m: Type<unknown>): void { appModule = m; }
export function appRoots(): unknown[] {
  if (!appModule) throw new Error('useAppModule(AppModule) must be called before a service profile is built');
  return Reflect.getMetadata('imports', appModule) ?? [];
}

export interface RootSelection { active: unknown[]; dependencyRoots: unknown[]; otherZone: unknown[]; shared: number; own: number }
/**
 * active = the zone's own roots plus SHARED. dependencyRoots = other-zone roots that kept modules still need for Nest DI (generated list, see
 * scripts/gen-service-dependencies.ts: each entry is a measured hidden coupling, "KeptService needs OtherZoneService"). otherZone = left out entirely.
 */
export function selectRoots(role: ServiceRole, roots: unknown[] = appRoots(), deps: readonly string[] = role === 'all' ? [] : DEPENDENCY_ROOTS[role].map((d) => d.module)): RootSelection {
  if (role === 'all') return { active: roots, dependencyRoots: [], otherZone: [], shared: roots.filter((r) => zoneOfRoot(r) === 'SHARED').length, own: roots.length };
  const own = ZONE_OF_ROLE[role];
  const keep = (r: unknown) => { const z = zoneOfRoot(r); return z === own || z === 'SHARED' || z === 'UNCLASSIFIED'; };
  const active = roots.filter(keep);
  const dependencyRoots = roots.filter((r) => !keep(r) && deps.includes(nestClass(r).name));
  return { active, dependencyRoots, otherZone: roots.filter((r) => !keep(r) && !dependencyRoots.includes(r)), shared: active.filter((r) => zoneOfRoot(r) === 'SHARED').length, own: active.filter((r) => zoneOfRoot(r) === own).length };
}

/** The Nest root module of a service: the selected AppModule roots, plus the service-health module (new routes, never in the monolith). */
export function createServiceModule(role: ServiceRole, extra: unknown[] = [], deps?: readonly string[]): Type<unknown> {
  if (role === 'all') { if (!appModule) throw new Error('useAppModule(AppModule) must be called first'); return appModule; }
  const sel = selectRoots(role, appRoots(), deps);
  const loaded = new Set([...sel.active, ...sel.dependencyRoots]);
  class ServiceRootModule {}
  Module({ imports: [...(extra as never[]), ...(appRoots().filter((r) => loaded.has(r)) as never[])] })(ServiceRootModule); // AppModule order kept: APP_GUARD order matters
  (ServiceRootModule as unknown as Record<symbol, unknown>)[SERVICE_ROOT] = role;
  Object.defineProperty(ServiceRootModule, 'name', { value: `${role === 'marketplace' ? 'Marketplace' : 'Provider'}ServiceModule` });
  return ServiceRootModule;
}

interface NestModuleNode { metatype?: Function; imports: Set<NestModuleNode>; controllers: Map<unknown, { metatype?: Function }> }
export const SERVICE_ROOT = Symbol('kiorly.service.root');
/** The role this Nest container was composed for (two services can live in one process, as in tests, so never read it from the environment per request). */
export function roleOfContainer(container: ModulesContainer): ServiceRole {
  for (const n of container.values() as Iterable<NestModuleNode>) { const r = n.metatype && (n.metatype as unknown as Record<symbol, unknown>)[SERVICE_ROOT]; if (typeof r === 'string') return r as ServiceRole; }
  return 'all';
}

/**
 * Controllers that belong to the OTHER zone and were loaded only because a kept module imports them. Walk the real Nest module graph from the service
 * root module, not entering a dependency-only (other-zone) root; whatever else is loaded is dependency-only.
 */
export function dependencyOnlyControllers(container: ModulesContainer, role: ServiceRole): Set<Function> {
  if (role === 'all') return new Set();
  const nodes = [...container.values()] as unknown as NestModuleNode[];
  const { dependencyRoots, otherZone } = selectRoots(role);
  const foreignRoots = new Set([...dependencyRoots, ...otherZone].map(nestClass));
  const keep = new Set<NestModuleNode>();
  const stack = nodes.filter((n) => n.metatype && (n.metatype as unknown as Record<symbol, unknown>)[SERVICE_ROOT]);
  while (stack.length) {
    const n = stack.pop()!;
    if (keep.has(n)) continue;
    keep.add(n);
    for (const c of n.imports) if (!(c.metatype && foreignRoots.has(c.metatype)) && !keep.has(c)) stack.push(c);
  }
  const out = new Set<Function>();
  for (const n of nodes) if (!keep.has(n)) for (const c of n.controllers.values()) if (c.metatype) out.add(c.metatype);
  return out;
}

/**
 * Global guard (APP_GUARD, first in the service root's imports so it runs before auth and flags): a controller that is only a dependency of this
 * service answers 404 with a stable code, and the gateway routes that path to the other service.
 */
@Injectable()
export class ServiceRouteGuard implements CanActivate {
  private blocked?: Set<Function>;
  constructor(private readonly container: ModulesContainer) {}
  canActivate(ctx: ExecutionContext): boolean {
    const role = roleOfContainer(this.container);
    this.blocked ??= dependencyOnlyControllers(this.container, role);
    if (this.blocked.has(ctx.getClass())) throw new NotFoundException({ code: 'ROUTE_NOT_SERVED_HERE', message: `This route is served by the other Kiorly service (this is the ${role} service)` });
    return true;
  }
}
