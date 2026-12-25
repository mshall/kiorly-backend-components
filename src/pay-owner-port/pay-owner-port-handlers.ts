import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { isPortServed } from '../common/ports/port-config';
import { PortError, PortRegistry, type PortCallContext, type PortHandler } from '../service-ports/service-ports-public';
import { PAY_OWNER_OPS, PAY_OWNER_PORT, PAY_OWNER_PORT_NAME, PayOwnerPortError, assertPayOwnerCommand, type PayOwnerOp, type PayOwnerPort } from '../common/ports/pay-owner-port';

/** A PayOwnerPortError crosses the wire as a PortError with the same status and code (the port server stores a definitive 4xx per key and replays it). */
const asPortError = (e: unknown): unknown => (e instanceof PayOwnerPortError ? new PortError(e.status, e.code, e.message, e.extra) : e);

/**
 * Owner side of the `pay-owner` port: binds each operation to the owner's LOCAL PayOwnerPort. Served only where `SEPARATION_PORT_PAY_OWNER_SERVE=true` (PortServerController answers 404 PORT_NOT_SERVED
 * otherwise), after the signature, the nonce and the caller allow-list. The command is validated again here (never trust the caller), the header key must equal the command's key, and only the known
 * fields of the command reach the owner. An unknown field is dropped, so a caller cannot reach a PayService option the port does not name.
 */
@Injectable()
export class PayOwnerPortHandlers implements OnModuleInit {
  constructor(@Optional() private readonly registry?: PortRegistry, @Optional() @Inject(PAY_OWNER_PORT) private readonly owner?: PayOwnerPort) {}
  handler(op: PayOwnerOp): PortHandler {
    return async (input: unknown, ctx?: PortCallContext) => {
      if (!this.owner || this.owner.mode !== 'LOCAL') throw new PortError(503, 'PAY_OWNER_NOT_LOCAL', 'this service does not own the Pay ledger');
      try {
        assertPayOwnerCommand(op, input as object);
        if (PAY_OWNER_OPS[op] && ctx?.idempotencyKey !== (input as { idempotencyKey?: string }).idempotencyKey) throw new PayOwnerPortError(400, 'PAY_OWNER_BAD_INPUT', 'the idempotency header must equal the command key');
        return await (this.owner[op] as (c: unknown) => Promise<unknown>)(input);
      } catch (e) { throw asPortError(e); }
    };
  }
  onModuleInit() {
    if (!this.registry) {
      // Loud, not silent: a service that serves the port (SEPARATION_PORT_PAY_OWNER_SERVE=true) without a PortRegistry would answer 501 PORT_OP_NOT_WIRED for every operation (W550 on TEST). Refuse to start.
      if (isPortServed(PAY_OWNER_PORT_NAME)) throw new Error('SEPARATION_PORT_PAY_OWNER_SERVE=true but no PortRegistry is available to PayOwnerPortHandlers: import ServicePortsModule next to PayOwnerPortModule');
      return;
    }
    for (const op of Object.keys(PAY_OWNER_OPS) as PayOwnerOp[]) this.registry.register(PAY_OWNER_PORT_NAME, op, this.handler(op));
  }
}
