import 'reflect-metadata';
import { CanActivate, ExecutionContext, Injectable, Module, NotFoundException, Type } from '@nestjs/common';
import { ModulesContainer } from '@nestjs/core';
import { ROOT_MODULE_ZONES, DEPENDENCY_ROOTS, type Zone } from '../common/consumer-inputs';

/**
 * Service roles (Docs/SERVICE_SEPARATION_DESIGN.md stage 4): the SAME apps/api code, composed four ways.
 *   all          the monolith (main.ts, the default; AppModule unchanged)
 *   marketplace  MARKETPLACE zone modules + SHARED platform modules (main-marketplace.ts)
 *   provider     PROVIDER zone modules + SHARED platform modules (main-provider.ts)
 *   admin        ADMIN zone modules + SHARED platform modules (Admin Control Center separation, step E1; no consumer composes it before E2)
 * A zone module of the OTHER side that a kept module still imports through Nest (a measured R1/R3 coupling) is loaded as a DEPENDENCY ONLY: its
 * providers exist so the kept module can start, its controllers answer 404 ROUTE_NOT_SERVED_HERE. Nothing here edits AppModule.
 */
export type ServiceRole = 'all' | 'marketplace' | 'provider' | 'admin';
export const SERVICE_ROLES: readonly ServiceRole[] = ['all', 'marketplace', 'provider', 'admin'];

export function resolveServiceRole(env: Record<string, string | undefined> = process.env): ServiceRole {
  const v = (env.KIORLY_SERVICE_ROLE ?? 'all').trim().toLowerCase();
  if (!(SERVICE_ROLES as readonly string[]).includes(v)) throw new Error(`KIORLY_SERVICE_ROLE must be one of ${SERVICE_ROLES.join(', ')} (got "${v}")`);
  return v as ServiceRole;
}

type SplitRole = Exclude<ServiceRole, 'all'>;
/** One entry per non-monolith role in each of the three tables below: the Record type makes a role added without one a compile error, the parity spec makes it a test failure. */
export const ZONE_OF_ROLE: Readonly<Record<SplitRole, Zone>> = { marketplace: 'MARKETPLACE', provider: 'PROVIDER', admin: 'ADMIN' };
/** Nest module class name of the composed root (one distinct name per role). */
export const SERVICE_MODULE_NAME: Readonly<Record<SplitRole, string>> = { marketplace: 'MarketplaceServiceModule', provider: 'ProviderServiceModule', admin: 'AdminServiceModule' };
/** Peer services named in `/health/service` detail. Informational only: readiness never consults a peer. */
export const PEERS_OF_ROLE: Readonly<Record<SplitRole, readonly Exclude<SplitRole, 'admin'>[]>> = { marketplace: ['provider'], provider: ['marketplace'], admin: ['marketplace', 'provider'] };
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

/**
 * Opt-in root exclusion (AH-C2 Phase B, S5): a service names AppModule roots that it must NOT mount at all, so that module's controllers, providers,
 * start-up work, schedulers and APP_GUARDs do not exist in this process. Nothing is excluded unless the composition root passes a non-empty list; with
 * no list every existing consumer composes exactly what it composed before. The list is data, not a role: `KIORLY_SERVICE_ROLE` keeps its three values
 * (a fourth value would be mapped by an unaware entrypoint to the monolith, which is fail-open).
 *   module    the AppModule root class name, as keyed in module-zones.json
 *   reason    why this service does not mount it (audit text, never empty)
 *   servedBy  which process serves those routes instead; informational, the edge routing is configured elsewhere
 * Fail closed: an entry that does not name an active root of this role, a duplicate, an empty reason, any exclusion under role `all`, or an excluded
 * root that a mounted module still imports through Nest, throws while the module is being composed. Nothing is ignored silently.
 */
export type ExclusionOwner = 'platform' | 'marketplace' | 'provider' | 'admin';
export interface RootExclusion { module: string; reason: string; servedBy: ExclusionOwner }
export const EXCLUSION_OWNERS: readonly ExclusionOwner[] = ['platform', 'marketplace', 'provider', 'admin'];

export interface RootSelection { active: unknown[]; dependencyRoots: unknown[]; otherZone: unknown[]; excluded: unknown[]; shared: number; own: number }
/**
 * active = the zone's own roots plus SHARED, minus the opt-in exclusions. dependencyRoots = other-zone roots that kept modules still need for Nest DI
 * (generated list, see scripts/gen-service-dependencies.ts: each entry is a measured hidden coupling, "KeptService needs OtherZoneService").
 * otherZone = left out because of its zone. excluded = left out because the service asked for it (RootExclusion).
 */
export function selectRoots(role: ServiceRole, roots: unknown[] = appRoots(), deps: readonly string[] = role === 'all' ? [] : (DEPENDENCY_ROOTS[role] ?? []).map((d) => d.module), exclusions: readonly RootExclusion[] = []): RootSelection {
  if (role === 'all') {
    if (exclusions.length) throw new Error('root exclusions are not allowed for role "all" (the monolith mounts every root; exclusions would be ignored silently)');
    return { active: roots, dependencyRoots: [], otherZone: [], excluded: [], shared: roots.filter((r) => zoneOfRoot(r) === 'SHARED').length, own: roots.length };
  }
  const own = ZONE_OF_ROLE[role];
  const keep = (r: unknown) => { const z = zoneOfRoot(r); return z === own || z === 'SHARED' || z === 'UNCLASSIFIED'; };
  const zoneActive = roots.filter(keep);
  const names = validateExclusions(exclusions, zoneActive.map((r) => nestClass(r).name), roots.map((r) => nestClass(r).name), role);
  const excluded = zoneActive.filter((r) => names.has(nestClass(r).name));
  const active = zoneActive.filter((r) => !excluded.includes(r));
  const dependencyRoots = roots.filter((r) => !keep(r) && deps.includes(nestClass(r).name));
  return { active, dependencyRoots, otherZone: roots.filter((r) => !keep(r) && !dependencyRoots.includes(r)), excluded, shared: active.filter((r) => zoneOfRoot(r) === 'SHARED').length, own: active.filter((r) => zoneOfRoot(r) === own).length };
}

function validateExclusions(exclusions: readonly RootExclusion[], activeNames: readonly string[], allNames: readonly string[], role: ServiceRole): Set<string> {
  const seen = new Set<string>();
  for (const e of exclusions) {
    const where = `root exclusion ${JSON.stringify(e?.module)} for role ${role}`;
    if (typeof e?.module !== 'string' || !e.module.trim()) throw new Error('root exclusion needs a module class name');
    if (typeof e.reason !== 'string' || !e.reason.trim()) throw new Error(`${where} needs a reason`);
    if (!EXCLUSION_OWNERS.includes(e.servedBy)) throw new Error(`${where} needs servedBy, one of ${EXCLUSION_OWNERS.join(', ')}`);
    if (seen.has(e.module)) throw new Error(`${where} is listed twice`);
    seen.add(e.module);
    if (!allNames.includes(e.module)) throw new Error(`${where} names no AppModule root (typo or stale list)`);
    if (!activeNames.includes(e.module)) throw new Error(`${where} names a root this role does not mount anyway (other zone); remove the entry`);
  }
  return seen;
}

/** Module classes a module imports through Nest metadata, resolving dynamic modules and forwardRef. A promise import cannot be read statically and is skipped. */
function importedClasses(m: unknown): Function[] {
  const meta = m as { module?: Function; imports?: unknown[] };
  const cls = nestClass(m);
  const raw = [...((Reflect.getMetadata('imports', cls) as unknown[] | undefined) ?? []), ...(meta.module && Array.isArray(meta.imports) ? meta.imports : [])];
  const out: Function[] = [];
  for (const i of raw) {
    const r = unwrapForwardRef(i);
    if (r && typeof (r as Promise<unknown>).then !== 'function') out.push(r as Function);
  }
  return out;
}

/** A forwardRef wrapper (also as a start node) resolves to the module it points to; anything else is returned as is. */
const unwrapForwardRef = (m: unknown): unknown => (m as { forwardRef?: () => unknown })?.forwardRef ? (m as { forwardRef: () => unknown }).forwardRef() : m;

/** For each excluded root, the mounted module (by class name) that still imports it, found by walking Nest import metadata from the modules that stay. */
export function excludedRootReferences(mounted: unknown[], excluded: unknown[]): Array<{ excluded: string; importedBy: string }> {
  const target = new Set(excluded.map((r) => nestClass(r).name));
  const found: Array<{ excluded: string; importedBy: string }> = [];
  const visited = new Set<Function>();
  const stack: unknown[] = [...mounted];
  while (stack.length) {
    const m = unwrapForwardRef(stack.pop());
    const cls = nestClass(m);
    if (visited.has(cls)) continue;
    visited.add(cls);
    // a start node (an entry of `extra`, a kept root) that is itself an excluded root is refused too: it would mount whole, with its start-up work and APP_GUARDs
    if (target.has(cls.name)) { found.push({ excluded: cls.name, importedBy: 'the mounted list (extra)' }); continue; }
    for (const child of importedClasses(m)) {
      const c = nestClass(child);
      if (target.has(c.name)) found.push({ excluded: c.name, importedBy: cls.name });
      else stack.push(child);
    }
  }
  return found;
}

/** The Nest root module of a service: the selected AppModule roots, plus the service-health module (new routes, never in the monolith). */
export function createServiceModule(role: ServiceRole, extra: unknown[] = [], deps?: readonly string[], exclusions: readonly RootExclusion[] = []): Type<unknown> {
  if (role === 'all') {
    if (!appModule) throw new Error('useAppModule(AppModule) must be called first');
    if (exclusions.length) throw new Error('root exclusions are not allowed for role "all" (the monolith mounts every root; exclusions would be ignored silently)');
    return appModule;
  }
  const sel = selectRoots(role, appRoots(), deps, exclusions);
  const stillImported = excludedRootReferences([...(extra as unknown[]), ...sel.active, ...sel.dependencyRoots], sel.excluded);
  if (stillImported.length) throw new Error(`root exclusion refused: ${stillImported.map((r) => `${r.excluded} is still imported by ${r.importedBy}`).join('; ')} (an imported module loads whole, with its controllers, providers and guards; exclude the importer too or break the import)`);
  const loaded = new Set([...sel.active, ...sel.dependencyRoots]);
  class ServiceRootModule {}
  Module({ imports: [...(extra as never[]), ...(appRoots().filter((r) => loaded.has(r)) as never[])] })(ServiceRootModule); // AppModule order kept: APP_GUARD order matters
  (ServiceRootModule as unknown as Record<symbol, unknown>)[SERVICE_ROOT] = role;
  (ServiceRootModule as unknown as Record<symbol, unknown>)[SERVICE_EXCLUSIONS] = Object.freeze(exclusions.map((e) => Object.freeze({ ...e })));
  Object.defineProperty(ServiceRootModule, 'name', { value: SERVICE_MODULE_NAME[role] });
  return ServiceRootModule;
}

interface NestModuleNode { metatype?: Function; imports: Set<NestModuleNode>; controllers: Map<unknown, { metatype?: Function }> }
export const SERVICE_ROOT = Symbol('kiorly.service.root');
export const SERVICE_EXCLUSIONS = Symbol('kiorly.service.exclusions');
/** The root exclusions this Nest container was composed with (empty for every service that passed none). */
export function exclusionsOfContainer(container: ModulesContainer): readonly RootExclusion[] {
  for (const n of container.values() as Iterable<NestModuleNode>) { const r = n.metatype && (n.metatype as unknown as Record<symbol, unknown>)[SERVICE_EXCLUSIONS]; if (Array.isArray(r)) return r as RootExclusion[]; }
  return [];
}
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
  const { dependencyRoots, otherZone, excluded } = selectRoots(role, appRoots(), undefined, exclusionsOfContainer(container));
  // an excluded root that is loaded anyway (an import the static check could not see) is treated as foreign: its controllers answer 404, never serve
  const foreignRoots = new Set([...dependencyRoots, ...otherZone, ...excluded].map(nestClass));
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
