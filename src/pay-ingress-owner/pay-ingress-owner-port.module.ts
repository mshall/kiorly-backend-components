import { Module, type DynamicModule } from '@nestjs/common';
import { isPortServed } from '../common/ports/port-config';
import { ServicePortsModule } from '../service-ports/service-ports-public';
import { PAY_INGRESS_OWNER_ENV, PAY_INGRESS_OWNER_HTTP_BODY_LIMIT_BYTES, PAY_INGRESS_OWNER_PORT_NAME, assertPayIngressOwnerBootEnv, type PayIngressLocalHandlers } from './pay-ingress-owner-contract';
import { PAY_INGRESS_OWNER_LOCAL_HANDLERS } from './pay-ingress-owner-local-handlers';
import { PayIngressOwnerPortHandlers } from './pay-ingress-owner-port-handlers';

type Env = Record<string, string | undefined>;

/**
 * L3 (q285): the signed port carries the PSP `rawBody` as a JSON string inside the request envelope (`HttpPortTransport`), so the owner composition's JSON body parser
 * must allow at least `PAY_INGRESS_OWNER_HTTP_BODY_LIMIT_BYTES` (8 MiB). Call this once on the owner Nest application BEFORE `init()`/`listen()`; the service apps'
 * `setupApp` already sets an 8 MB global JSON limit, while a framework default (~100 kB) would answer 413 before the handler for a signed delivery the 1 MiB closed
 * input contract accepts (the caller would then map that to a retryable 503). Replaces the default JSON parser (Nest skips its own once this one is applied) and
 * keeps `rawBody` for the signature check. Idempotent; returns the same app.
 */
export function configurePayIngressOwnerBodyLimit<T extends object>(app: T): T {
  (app as { useBodyParser?: (type: string, options?: Record<string, unknown>) => unknown }).useBodyParser?.('json', { limit: PAY_INGRESS_OWNER_HTTP_BODY_LIMIT_BYTES });
  return app;
}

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
