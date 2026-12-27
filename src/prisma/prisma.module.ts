import { Global, Module } from '@nestjs/common';
import { DataClients } from './data-split/data-clients';
import { PrismaService } from './prisma.service';
import { hasPrismaServiceBeenConstructed, resetPrismaServiceConstructedForTests } from './prisma-construction';
import { ZoneReads } from './zone-reads';

// DataClients: per-database clients behind the PrismaService seam. Default (DATA_SPLIT_ENABLED not "true"): all three names are the PrismaService instance.
// DataSplitModule (global, inert until used; cross-database events and read replicas) now lives in outbox/data-split and is imported by OutboxModule: prisma is the lower layer and must not import outbox.
@Global()
// Built by a factory: the constructor takes optional test seams (config, loader) that Nest cannot inject.
@Module({ providers: [PrismaService, ZoneReads, { provide: DataClients, useFactory: (main: PrismaService) => new DataClients(main), inject: [PrismaService] }], exports: [PrismaService, DataClients, ZoneReads] })
export class PrismaModule {
  /**
   * Process-level, idempotent: applies `extend` to the ONE `PrismaService` of the static `PrismaModule` (the class every platform and product module imports),
   * so there is a single `PrismaService` and a single `ZoneReads` in the container. Call it BEFORE the Nest application (or testing module) is created: Nest reads the
   * module providers at scan time. Same `extend` function again = no-op; a different one = throws. Never called = the static module is exactly as it always was.
   */
  static configure(opts: PrismaModuleRegisterOptions): void { configurePrismaModule(opts); }
  /** @deprecated Alias of `configure` that returns the static module (ONE module class, so no second `PrismaService`). Use `PrismaModule.configure({ extend })` and import `PrismaModule`. */
  static register(opts: PrismaModuleRegisterOptions): typeof PrismaModule { configurePrismaModule(opts); return PrismaModule; }
}

const DEFAULT_PROVIDERS: readonly unknown[] = Object.freeze([...(Reflect.getMetadata('providers', PrismaModule) as unknown[])]);
let configuredExtend: PrismaModuleRegisterOptions['extend'] | undefined;

function configurePrismaModule(opts: PrismaModuleRegisterOptions): void {
  if (!opts || typeof opts.extend !== 'function') throw new Error('PrismaModule.configure: options.extend must be a function');
  if (configuredExtend) {
    if (configuredExtend === opts.extend) return;
    throw new Error('PrismaModule.configure: already configured with a different extend function (one extension per process)');
  }
  if (hasPrismaServiceBeenConstructed()) throw new Error('PrismaModule.configure: a PrismaService was already constructed; call configure before the Nest application is created');
  configuredExtend = opts.extend;
  const extend = opts.extend;
  // Same shape as the former PrismaRegisteredModule providers, on the static module class: real class under PRISMA_RAW (lifecycle runs on it), public token = extend(raw).
  Reflect.defineMetadata('providers', [
    { provide: PRISMA_RAW, useClass: PrismaService },
    { provide: PrismaService, useFactory: (raw: PrismaService) => assertClientShape(extend(raw)), inject: [PRISMA_RAW] },
    ZoneReads,
    { provide: DataClients, useFactory: (main: PrismaService) => new DataClients(main), inject: [PrismaService] },
  ], PrismaModule);
}

/** Test seam only: restores the default (unconfigured) providers so specs can configure again. Never call it in application code. */
export function resetPrismaModuleConfigurationForTests(): void {
  configuredExtend = undefined;
  resetPrismaServiceConstructedForTests();
  Reflect.defineMetadata('providers', [...DEFAULT_PROVIDERS], PrismaModule);
}

/**
 * Private token of the REAL PrismaService instance in `PrismaModule.register`. Nest runs onModuleInit / onModuleDestroy on the instance a provider returns;
 * `$extends` returns a different object without those hooks, so the class stays registered under this token (lifecycle runs on it) and the public
 * `PrismaService` token maps to the extended client. Not exported by the module: consumers keep injecting `PrismaService`.
 */
export const PRISMA_RAW = 'KIORLY_PRISMA_RAW';

export interface PrismaModuleRegisterOptions {
  /** Wraps the real client (for example `withAuditOutbox(base, ...)`). Called once, at provider creation; must return an object with the same delegates and `$transaction`. */
  extend: (base: PrismaService) => unknown;
}

const LIFECYCLE_HOOKS: ReadonlySet<string | symbol> = new Set(['onModuleInit', 'onModuleDestroy']);

/**
 * Measured (W826, real Prisma 7 `$extends` under a booted Nest): the extended client is a Proxy that still exposes `onModuleInit` and `onModuleDestroy`
 * (forwarded to the base client), so Nest called them a second time on the extended object (`$connect` twice on the raw instance after init). The lifecycle
 * must run once, on the raw instance registered under PRISMA_RAW, so the object behind the public token hides exactly these two names and forwards everything else.
 * This also covers `extend` returning the raw instance itself (mode off): Nest would otherwise run the hooks twice on one object registered under two tokens.
 */
function withoutLifecycleHooks<T extends object>(client: T): T {
  return new Proxy(client, {
    get: (target, prop) => (LIFECYCLE_HOOKS.has(prop) ? undefined : Reflect.get(target, prop)),
    has: (target, prop) => (LIFECYCLE_HOOKS.has(prop) ? false : Reflect.has(target, prop)),
  });
}

function assertClientShape(client: unknown): PrismaService {
  const c = client as { $transaction?: unknown } | null | undefined;
  if (!c || typeof c !== 'object' || typeof c.$transaction !== 'function') {
    throw new Error('PrismaModule.configure: extend() must return a Prisma client (an object with $transaction)');
  }
  return withoutLifecycleHooks(client as PrismaService);
}
