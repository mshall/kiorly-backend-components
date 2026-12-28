import { Inject, Injectable, Optional, type OnModuleInit } from '@nestjs/common';
import { isPortServed } from '../common/ports/port-config';
import {
  PAY_ADMIN_OWNER_ERROR, PAY_ADMIN_OWNER_ENV, PAY_ADMIN_OWNER_OPS, PAY_ADMIN_OWNER_PORT_NAME, assertPayAdminOwnerBootEnv, createPayAdminOwnerPortHandler,
  type PayAdminOwnerOp,
} from '../common/ports/pay-admin-owner-port';
import { PortError, PortRegistry, type PortCallContext, type PortHandler } from '../service-ports/service-ports-public';
import { PAY_ADMIN_OWNER_LOCAL_HANDLERS, type PayAdminLocalHandlers } from './pay-admin-owner-local-handlers';

const SAFE_MSG: Record<string, string> = {
  [PAY_ADMIN_OWNER_ERROR.BAD_INPUT]: 'invalid pay admin owner input',
  [PAY_ADMIN_OWNER_ERROR.NOT_LOCAL]: 'this process does not own the tables locally',
  [PAY_ADMIN_OWNER_ERROR.UNAVAILABLE]: 'pay admin owner unavailable',
};

/** Closed owner boundary: only the exact 3 (status, code) pairs cross as PortError with fixed messages; everything else is clean 503. */
export function toBoundaryPortError(err: unknown): PortError {
  if (err && typeof err === 'object') {
    const status: unknown = (err as { status?: unknown }).status;
    const code: unknown = (err as { code?: unknown }).code;
    if (
      (status === 400 && code === PAY_ADMIN_OWNER_ERROR.BAD_INPUT)
      || (status === 503 && code === PAY_ADMIN_OWNER_ERROR.NOT_LOCAL)
      || (status === 503 && code === PAY_ADMIN_OWNER_ERROR.UNAVAILABLE)
    ) {
      return new PortError(status, code, SAFE_MSG[code]);
    }
  }
  return new PortError(503, PAY_ADMIN_OWNER_ERROR.UNAVAILABLE, SAFE_MSG[PAY_ADMIN_OWNER_ERROR.UNAVAILABLE]);
}

@Injectable()
export class PayAdminOwnerPortHandlers implements OnModuleInit {
  constructor(
    @Inject(PortRegistry) private readonly registry: PortRegistry,
    @Inject(PAY_ADMIN_OWNER_LOCAL_HANDLERS) private readonly local: PayAdminLocalHandlers,
    @Optional() @Inject(PAY_ADMIN_OWNER_ENV) private readonly env: Record<string, string | undefined> = process.env,
  ) {}

  onModuleInit(): void {
    const env = this.env ?? process.env;
    assertPayAdminOwnerBootEnv(env);
    if (!isPortServed('pay-admin-owner', env)) return;
    for (const op of Object.keys(PAY_ADMIN_OWNER_OPS) as PayAdminOwnerOp[]) {
      const pure = createPayAdminOwnerPortHandler(op, this.local, env);
      const wrapped: PortHandler = async (input: unknown, ctx: PortCallContext) => {
        try { return await pure(input, ctx); }
        catch (e) { throw toBoundaryPortError(e); }
      };
      this.registry.register(PAY_ADMIN_OWNER_PORT_NAME, op, wrapped);
    }
  }
}
