import { DynamicModule, Global, Module } from '@nestjs/common';
import { DataClients } from './data-split/data-clients';
import { PrismaService } from './prisma.service';
import { ZoneReads } from './zone-reads';

// DataClients: per-database clients behind the PrismaService seam. Default (DATA_SPLIT_ENABLED not "true"): all three names are the PrismaService instance.
// DataSplitModule (global, inert until used; cross-database events and read replicas) now lives in outbox/data-split and is imported by OutboxModule: prisma is the lower layer and must not import outbox.
@Global()
// Built by a factory: the constructor takes optional test seams (config, loader) that Nest cannot inject.
@Module({ providers: [PrismaService, ZoneReads, { provide: DataClients, useFactory: (main: PrismaService) => new DataClients(main), inject: [PrismaService] }], exports: [PrismaService, DataClients, ZoneReads] })
export class PrismaModule {
  /** See `prismaRegisteredModule`. The static module above stays as it was. */
  static register(opts: PrismaModuleRegisterOptions): DynamicModule { return prismaRegisteredModule(opts); }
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

/** Carrier module of `PrismaModule.register`. Empty on purpose: all providers come from the dynamic part, so no token is declared twice (no override-order question). */
@Global()
@Module({})
export class PrismaRegisteredModule {}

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
    throw new Error('PrismaModule.register: extend() must return a Prisma client (an object with $transaction)');
  }
  return withoutLifecycleHooks(client as PrismaService);
}

/**
 * Additive alternative to the static `PrismaModule` (which is unchanged): same three exports (PrismaService, DataClients, ZoneReads), but the public
 * `PrismaService` token resolves to `extend(rawService)`. `DataClients` is built from that public token, so single-database mode holds the extended client too.
 */
export function prismaRegisteredModule(opts: PrismaModuleRegisterOptions): DynamicModule {
  if (!opts || typeof opts.extend !== 'function') throw new Error('PrismaModule.register: options.extend must be a function');
  return {
    module: PrismaRegisteredModule,
    global: true,
    providers: [
      { provide: PRISMA_RAW, useClass: PrismaService },
      { provide: PrismaService, useFactory: (raw: PrismaService) => assertClientShape(opts.extend(raw)), inject: [PRISMA_RAW] },
      ZoneReads,
      { provide: DataClients, useFactory: (main: PrismaService) => new DataClients(main), inject: [PrismaService] },
    ],
    exports: [PrismaService, DataClients, ZoneReads],
  };
}
