import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { isPortServed } from '../common/ports/port-config';
import { PortError, PortRegistry, type PortCallContext, type PortHandler } from '../service-ports/service-ports-public';
import {
  PAY_INGRESS_OWNER_ENV, PAY_INGRESS_OWNER_ERROR, PAY_INGRESS_OWNER_PORT_NAME, assertPayIngressOwnerBootEnv, createPayIngressOwnerPortHandler,
  type PayIngressLocalHandlers,
} from './pay-ingress-owner-contract';
import { PAY_INGRESS_OWNER_LOCAL_HANDLERS } from './pay-ingress-owner-local-handlers';

type Env = Record<string, string | undefined>;

const SAFE_MSG: Record<string, string> = {
  [PAY_INGRESS_OWNER_ERROR.BAD_INPUT]: 'invalid PSP delivery',
  [PAY_INGRESS_OWNER_ERROR.NOT_LOCAL]: 'this process is not the pay ingress owner',
  [PAY_INGRESS_OWNER_ERROR.UNAVAILABLE]: 'pay ingress owner unavailable',
};

/** Closed owner boundary: only the exact three (status, code) pairs cross as PortError with fixed messages; everything else is a clean 503. */
export function toBoundaryPortError(err: unknown): PortError {
  if (err && typeof err === 'object') {
    const status: unknown = (err as { status?: unknown }).status;
    const code: unknown = (err as { code?: unknown }).code;
    if (
      (status === 400 && code === PAY_INGRESS_OWNER_ERROR.BAD_INPUT)
      || (status === 503 && code === PAY_INGRESS_OWNER_ERROR.NOT_LOCAL)
      || (status === 503 && code === PAY_INGRESS_OWNER_ERROR.UNAVAILABLE)
    ) {
      return new PortError(status, code, SAFE_MSG[code]);
    }
  }
  return new PortError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, SAFE_MSG[PAY_INGRESS_OWNER_ERROR.UNAVAILABLE]);
}

/**
 * Registers the owner ingress op on the signed port server, ONLY while `SEPARATION_PORT_PAY_INGRESS_OWNER_SERVE=true` (default OFF) and after the boot
 * guard (strict flag, non-empty caller allow-list, never on a pay-admin-owner caller process). Nothing is logged: the fixed PortError messages are the
 * only detail that leaves the handler.
 */
@Injectable()
export class PayIngressOwnerPortHandlers implements OnModuleInit {
  constructor(
    @Inject(PortRegistry) private readonly registry: PortRegistry,
    @Inject(PAY_INGRESS_OWNER_LOCAL_HANDLERS) private readonly local: PayIngressLocalHandlers,
    @Optional() @Inject(PAY_INGRESS_OWNER_ENV) private readonly env: Env = process.env,
  ) {}

  onModuleInit(): void {
    const env = this.env ?? process.env;
    assertPayIngressOwnerBootEnv(env);
    if (!isPortServed(PAY_INGRESS_OWNER_PORT_NAME, env)) return;
    const pure = createPayIngressOwnerPortHandler(this.local, env);
    const wrapped: PortHandler = async (input: unknown, ctx: PortCallContext) => {
      try { return await pure(input, ctx); }
      catch (e) { throw toBoundaryPortError(e); }
    };
    this.registry.register(PAY_INGRESS_OWNER_PORT_NAME, 'acceptPspWebhook', wrapped);
  }
}
