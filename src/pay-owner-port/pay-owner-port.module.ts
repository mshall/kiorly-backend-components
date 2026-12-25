import { DynamicModule, Global, Inject, Injectable, Module, OnApplicationBootstrap } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PayService } from '../pay/pay-public';
import { HttpPortTransport, ServicePortsModule, peerUrl, portSecrets, type Env } from '../service-ports/service-ports-public';
import { isPortServed } from '../common/ports/port-config';
import { PAY_OWNER_PORT, PAY_OWNER_PORT_NAME, payOwnerPortMode, type PayOwnerPort } from '../common/ports/pay-owner-port';
import { LocalPayOwnerPort } from './local-pay-owner-port';
import { PayOwnerPortHandlers } from './pay-owner-port-handlers';
import { RemotePayOwnerPort } from './remote-pay-owner-port';
import { installPayOwnerRoute, type PayOwnerRouteOptions } from './pay-owner-route';

export const PAY_OWNER_ROUTE_OPTIONS = Symbol('PAY_OWNER_ROUTE_OPTIONS');

/** The route options built from the service's own providers (for example a Prisma client for the tenant lookups). */
export interface PayOwnerRouteFactory { inject?: any[]; useFactory: (...deps: any[]) => PayOwnerRouteOptions }

/** Start-up check of REMOTE mode (fail closed): the owner URL (SEPARATION_PEER_SHARED_URL) and the pair secret must exist, or the service refuses to boot instead of accepting a payment it cannot route. Names only, never values. */
export function assertPayOwnerPortConfig(env: Env = process.env): 'LOCAL' | 'REMOTE' {
  const mode = payOwnerPortMode(env);
  if (mode === 'LOCAL') return mode;
  const missing: string[] = [];
  if (!peerUrl('SHARED', env)) missing.push('SEPARATION_PEER_SHARED_URL');
  if (!portSecrets(env).length) missing.push('SEPARATION_PORT_SECRET (secret reference, 32+ characters)');
  if (missing.length) throw new Error(`PAY_OWNER_PORT_REMOTE=true is on but not configured: ${missing.join(', ')}`);
  return mode;
}

/** REMOTE mode only: replaces the money-writing methods of this service's PayService with owner calls once the application is up. */
@Injectable()
export class PayOwnerRouteInstaller implements OnApplicationBootstrap {
  installed?: ReturnType<typeof installPayOwnerRoute>;
  constructor(private readonly moduleRef: ModuleRef, @Inject(PAY_OWNER_PORT) private readonly port: PayOwnerPort, @Inject(PAY_OWNER_ROUTE_OPTIONS) private readonly options: PayOwnerRouteOptions) {}
  onApplicationBootstrap() { this.installed = installPayOwnerRoute(this.moduleRef.get(PayService, { strict: false }), this.port, this.options); }
}

/**
 * Wires the PayOwnerPort. `PAY_OWNER_PORT_REMOTE` unset or false (the default): LOCAL, today's behaviour, nothing routed (the owner of the ledger also serves the port to others when `SEPARATION_PORT_PAY_OWNER_SERVE=true`).
 * `true`: REMOTE, the service holds no ledger; the route is installed and every money write goes to the owner.
 * `options` (REMOTE only) resolves the tenant of a booking and of a payment from this service's own data.
 */
@Global()
@Module({})
export class PayOwnerPortModule {
  static register(options?: { env?: Env; route?: PayOwnerRouteOptions | PayOwnerRouteFactory; transport?: HttpPortTransport }): DynamicModule {
    const env = options?.env ?? process.env;
    const mode = assertPayOwnerPortConfig(env);
    if (mode === 'REMOTE') {
      if (!options?.route) throw new Error('PAY_OWNER_PORT_REMOTE=true needs the route options (product, tenantOfBooking, tenantOfPayment)');
      return {
        module: PayOwnerPortModule,
        providers: [{ provide: PAY_OWNER_PORT, useFactory: () => new RemotePayOwnerPort(options.transport ?? new HttpPortTransport({ env })) }, typeof (options.route as PayOwnerRouteFactory).useFactory === 'function' ? { provide: PAY_OWNER_ROUTE_OPTIONS, useFactory: (options.route as PayOwnerRouteFactory).useFactory, inject: (options.route as PayOwnerRouteFactory).inject ?? [] } : { provide: PAY_OWNER_ROUTE_OPTIONS, useValue: options.route }, PayOwnerRouteInstaller],
        exports: [PAY_OWNER_PORT],
      };
    }
    // W552: the handlers register on the PortRegistry that ServicePortsModule provides. Without this import the registry was not visible here (`@Optional()` hid it) and every operation answered 501 PORT_OP_NOT_WIRED.
    // Imported only where the port is served, so a service that does not serve it (the monolith, a LOCAL caller) gets no port server and no new routes. Nest shares one ServicePortsModule instance per application.
    const serves = isPortServed(PAY_OWNER_PORT_NAME, env);
    return { module: PayOwnerPortModule, imports: serves ? [ServicePortsModule] : [], providers: [{ provide: PAY_OWNER_PORT, useClass: LocalPayOwnerPort }, PayOwnerPortHandlers], exports: [PAY_OWNER_PORT] };
  }
}
