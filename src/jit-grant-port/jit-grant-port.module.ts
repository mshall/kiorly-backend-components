import { DynamicModule, Global, Module } from '@nestjs/common';
import { PrismaModule } from '../prisma/prisma.module';
import { PrismaService } from '../prisma/prisma.service';
import { HttpPortTransport, PortRegistry, ServicePortsModule, peerUrl, portSecrets, type Env } from '../service-ports/service-ports-public';
import { isPortRemote, isPortServed } from '../common/ports/port-config';
import { JIT_GRANT_PORT_NAME, JIT_GRANT_READER } from '../common/ports/jit-grant-port';
import { LocalJitGrantReader } from './local-jit-grant-reader';
import { RemoteJitGrantReader, JIT_GRANT_HTTP_TIMEOUT_MS } from './remote-jit-grant-reader';
import { JitGrantPortHandlers } from './jit-grant-port-handlers';

/**
 * Start-up check of REMOTE mode (fail closed): the owner URL (`SEPARATION_PEER_SHARED_URL`) and a pair secret of 32+ characters must exist, or the service refuses to boot instead of accepting
 * an answer it could not verify. Names only, never values. Returns whether remote mode is on.
 */
export function assertJitGrantPortConfig(env: Env = process.env): boolean {
  if (!isPortRemote(JIT_GRANT_PORT_NAME, env)) return false;
  const missing: string[] = [];
  if (!peerUrl('SHARED', env)) missing.push('SEPARATION_PEER_SHARED_URL');
  if (!portSecrets(env).length) missing.push('SEPARATION_PORT_SECRET (secret reference, 32+ characters)');
  if (missing.length) throw new Error(`jit-grant-owner remote mode is on but not configured: ${missing.join(', ')}`);
  return true;
}

/**
 * A0G-06 P1b, G1 design sections 7 and 11: wires the `jit-grant-owner` read port. `@Global()` on purpose: `JwtAuthGuard` is a provider of `AuthModule`, and Nest resolves its optional 5th
 * `JIT_GRANT_READER` dependency only from its own module or from exported providers of a @Global module. AuthModule registers NO default reader, so an application that does not import this
 * module (or imports it without `withReader`) keeps `jitReader === undefined` and runs the unchanged local Prisma block.
 *
 * `withReader` defaults to FALSE. When true:
 *  - remote (`SEPARATION_PORT_JIT_GRANT_OWNER_REMOTE=true`, or global `KIORLY_PORT_TRANSPORT=http` for the non-owner zone): exports `JIT_GRANT_READER` bound to `RemoteJitGrantReader`
 *    over one `HttpPortTransport` with `retries: 0`, `retryBudget: false`, `deadlineMs: 500`, `breakerScope: 'op-class'`, `breakerThreshold: 5`, `breakerResetMs: 15_000`. No PrismaModule,
 *    no ServicePortsModule, no local reader is constructed on this path;
 *  - local (default): exports `JIT_GRANT_READER` bound to `LocalJitGrantReader` over the service's PrismaService (same database).
 * When `SEPARATION_PORT_JIT_GRANT_OWNER_SERVE=true` the module also imports `ServicePortsModule` (the PortRegistry/PortServerController) and registers `JitGrantPortHandlers` for the one
 * read-only op. A caller that does not serve the port never pulls the port server graph into its process.
 */
@Global()
@Module({})
export class JitGrantPortModule {
  static register(options?: { env?: Env; transport?: HttpPortTransport; withReader?: boolean }): DynamicModule {
    const env = options?.env ?? process.env;
    const withReader = options?.withReader === true;
    const remote = isPortRemote(JIT_GRANT_PORT_NAME, env);
    if (remote) assertJitGrantPortConfig(env);
    const serves = isPortServed(JIT_GRANT_PORT_NAME, env);
    const imports: any[] = [];
    const providers: any[] = [];
    const exports: any[] = [];
    let needPrisma = false;
    if (serves) { imports.push(ServicePortsModule); needPrisma = true; }
    if (withReader) {
      if (remote) {
        const transport = options?.transport ?? new HttpPortTransport({
          env, retries: 0, retryBudget: false, deadlineMs: JIT_GRANT_HTTP_TIMEOUT_MS,
          breakerScope: 'op-class', breakerThreshold: 5, breakerResetMs: 15_000,
        });
        providers.push({ provide: JIT_GRANT_READER, useFactory: () => new RemoteJitGrantReader(transport, env) });
      } else {
        needPrisma = true;
        providers.push({ provide: JIT_GRANT_READER, useFactory: (prisma: PrismaService) => new LocalJitGrantReader(prisma), inject: [PrismaService] });
      }
      exports.push(JIT_GRANT_READER);
    }
    if (serves) {
      providers.push({
        provide: JitGrantPortHandlers,
        useFactory: (prisma: PrismaService, registry: PortRegistry) => new JitGrantPortHandlers(registry, new LocalJitGrantReader(prisma), env),
        inject: [PrismaService, PortRegistry],
      });
    }
    if (needPrisma) imports.push(PrismaModule);
    return { module: JitGrantPortModule, imports, providers, exports };
  }
}
