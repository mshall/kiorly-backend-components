import { Inject, Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { isPortServed } from '../common/ports/port-config';
import { PortError, PortRegistry, type PortCallContext, type PortHandler } from '../service-ports/service-ports-public';
import { COMMS_OWNER_ERROR, COMMS_OWNER_OPS, COMMS_OWNER_PORT, COMMS_OWNER_PORT_NAME, CommsOwnerPortError, assertCommsOwnerCall, type CommsOwnerOp, type CommsOwnerPort } from '../common/ports/comms-owner-port';

/** A CommsOwnerPortError crosses the wire as a PortError with the same status and code (the port server stores a definitive 4xx per key and replays it). */
const asPortError = (e: unknown): unknown => (e instanceof CommsOwnerPortError ? new PortError(e.status, e.code, e.message, e.extra) : e);

/**
 * Owner side of the `comms-owner` port: binds each operation to the owner's LOCAL CommsOwnerPort. Served only where `SEPARATION_PORT_COMMS_OWNER_SERVE=true` (PortServerController answers 404 PORT_NOT_SERVED otherwise),
 * after the signature, the nonce and the caller allow-list. The call is validated again here (never trust the caller), the header key must equal the command key, and the owner reads only the known fields.
 */
@Injectable()
export class CommsOwnerPortHandlers implements OnModuleInit {
  constructor(@Optional() private readonly registry?: PortRegistry, @Optional() @Inject(COMMS_OWNER_PORT) private readonly owner?: CommsOwnerPort) {}
  handler(op: CommsOwnerOp): PortHandler {
    return async (input: unknown, ctx?: PortCallContext) => {
      if (!this.owner || this.owner.mode !== 'LOCAL') throw new PortError(503, COMMS_OWNER_ERROR.NOT_LOCAL, 'this service does not own the comms tables');
      try {
        assertCommsOwnerCall(op, input as object);
        // `source` is only a claim of the caller. Over the wire the owner lifts a switch only when it has opted in (default off): a caller that is allowed but compromised cannot re-enable a channel by writing `source: PATIENT`.
        // W1 slice 2: lifting a suppression also turns messaging back on, so it sits behind the SAME owner opt-in (one-way consent ratchet; LOCAL unaffected, `addSuppression` is restricted-by-write only).
        const ratchet = op === 'setPreference' ? (input as { enabled?: boolean }).enabled === true : op === 'liftSuppression';
        if (ctx?.remote && ratchet && process.env.SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE !== 'true') {
          throw new CommsOwnerPortError(403, COMMS_OWNER_ERROR.RATCHET, op === 'liftSuppression' ? 'this owner does not accept a remote request to lift a suppression' : 'this owner does not accept a remote request to turn a channel on');
        }
        if (COMMS_OWNER_OPS[op] && ctx?.idempotencyKey !== (input as { idempotencyKey?: string }).idempotencyKey) throw new CommsOwnerPortError(400, COMMS_OWNER_ERROR.BAD_INPUT, 'the idempotency header must equal the command key');
        return await (this.owner[op] as (c: unknown) => Promise<unknown>)(input);
      } catch (e) { throw asPortError(e); }
    };
  }
  onModuleInit() {
    if (!this.registry) {
      // Loud, not silent (the W552 lesson): serving the port without a PortRegistry would answer 501 PORT_OP_NOT_WIRED for every operation. Refuse to start.
      if (isPortServed(COMMS_OWNER_PORT_NAME)) throw new Error('SEPARATION_PORT_COMMS_OWNER_SERVE=true but no PortRegistry is available to CommsOwnerPortHandlers: import ServicePortsModule next to CommsOwnerPortModule');
      return;
    }
    for (const op of Object.keys(COMMS_OWNER_OPS) as CommsOwnerOp[]) this.registry.register(COMMS_OWNER_PORT_NAME, op, this.handler(op));
  }
}
