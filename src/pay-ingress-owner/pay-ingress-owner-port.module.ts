import { Module, type DynamicModule } from '@nestjs/common';
import { isPortServed } from '../common/ports/port-config';
import { ServicePortsModule } from '../service-ports/service-ports-public';
import { PAY_INGRESS_OWNER_ENV, PAY_INGRESS_OWNER_PORT_NAME, assertPayIngressOwnerBootEnv, type PayIngressLocalHandlers } from './pay-ingress-owner-contract';
import { PAY_INGRESS_OWNER_LOCAL_HANDLERS } from './pay-ingress-owner-local-handlers';
import { PayIngressOwnerPortHandlers } from './pay-ingress-owner-port-handlers';

type Env = Record<string, string | undefined>;

/**
 * Owner-serving composition only (PLATFORM Pay owner process, D-1): bare import registers nothing; `forOwner` returns an empty module while
 * `SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE` is unset or false (default OFF). When serving it imports ServicePortsModule (one PortRegistry and the signed
 * PortServerController route) and registers the single `acceptPspWebhook` handler. The composition supplies the real local handlers over PayService, for
 * example `useFactory: (pay: PayService) => buildPayIngressLocalHandlers({ pay }), inject: [PayService]`.
 */
@Module({})
export class PayIngressOwnerPortModule {
  static forOwner(
    local: { inject?: any[]; useFactory: (...deps: any[]) => PayIngressLocalHandlers | Promise<PayIngressLocalHandlers> },
    env: Env = process.env,
  ): DynamicModule {
    // L2 (q770r): the boot assertion runs at module build, so a malformed SERVE value, SERVE without a caller allow-list, or SERVE on a pay-admin-owner
    // caller process refuses the boot loudly instead of silently returning an empty module. SERVE unset/false stays the inert empty module.
    assertPayIngressOwnerBootEnv(env);
    if (!isPortServed(PAY_INGRESS_OWNER_PORT_NAME, env)) return { module: PayIngressOwnerPortModule, imports: [], providers: [], exports: [] };
    return {
      module: PayIngressOwnerPortModule,
      imports: [ServicePortsModule],
      providers: [
        { provide: PAY_INGRESS_OWNER_ENV, useValue: env },
        { provide: PAY_INGRESS_OWNER_LOCAL_HANDLERS, useFactory: local.useFactory, inject: local.inject ?? [] },
        PayIngressOwnerPortHandlers,
      ],
      exports: [PAY_INGRESS_OWNER_LOCAL_HANDLERS, PayIngressOwnerPortHandlers],
    };
  }
}
