import { isNonMethodProbe } from './owner-port-clients';
import { Injectable, OnModuleInit, Optional } from '@nestjs/common';
import { OutboxService } from '../outbox/outbox-public';
import { PrismaService } from '../prisma/prisma.service';
import { PortError, PortUnavailableError, portDeadlineAt, toPortError, wire, type PortName } from './port-contract';
import { PORT_DEFS } from './port-definitions';
import { isOpRemote, portSecrets, type Env } from './port-config';
import { HttpPortTransport } from './http-port-transport';
import { execIdempotent } from './idempotent-exec';
import { PortRegistry } from './port-registry';
import { PortStateStore } from './port-state-store';
import { bodyHash } from './port-signing';
import { SEND_DIRECT_TIERS, registerSendDirectTiers, tierEnqueueInput, type SendDirectTier } from './port-retry-tiers';

export interface CallOptions { idempotencyKey?: string; /** `false`: a durable op is NOT queued when the peer is unavailable (the caller owns its retry); `true` never makes a non-durable op durable */ queue?: boolean; /** notify.sendDirect only: the age tier of the durable queue (P12-02-4b); absent = today's single type and policy. */ tier?: SendDirectTier }
export type PortClient = Record<string, (input?: any, opts?: CallOptions) => Promise<any>>;
export const QUEUED = Symbol.for('kiorly.port.queued');

/**
 * What callers use. `clients.get('booking').hold(input, { idempotencyKey })` runs in process (handler registered in this service) while the port's REMOTE
 * flag is OFF, and over signed HTTP when it is ON. A durable op whose peer is unavailable is queued in the existing outbox (dedupe key = idempotency key,
 * retried with backoff, DEAD after 8 attempts) and answers `{ queued: true }`.
 */
@Injectable()
export class PortClients implements OnModuleInit {
  constructor(
    private readonly registry: PortRegistry,
    private readonly store: PortStateStore,
    private readonly transport: HttpPortTransport,
    @Optional() private readonly outbox?: OutboxService,
    @Optional() private readonly prisma?: PrismaService,
  ) {}
  env: Env = process.env; // overridable in tests

  onModuleInit() {
    if (!this.outbox) return;
    for (const def of Object.values(PORT_DEFS)) for (const [op, o] of Object.entries(def.ops)) {
      if (o.durable) {
        const handler = async (ev: { payload: any }) => { await this.transport.call(def, op, ev.payload.input, ev.payload.key); };
        this.outbox.register(`svc.port.${def.name}.${op}`, handler);
        registerSendDirectTiers(this.outbox, def.name, op, handler);
      }
    }
  }

  get(port: PortName): PortClient {
    const def = PORT_DEFS[port];
    return new Proxy({} as PortClient, {
      get: (_t, op: string | symbol) => (typeof op !== 'string' || isNonMethodProbe(op) ? undefined : (input?: unknown, opts: CallOptions = {}) => this.call(port, op, input, opts)),
      has: (_t, op: string) => op in def.ops,
    });
  }

  async call(port: PortName, op: string, input: unknown, opts: CallOptions = {}): Promise<any> {
    const def = PORT_DEFS[port], opDef = def.ops[op];
    if (!opDef) throw new PortError(404, 'PORT_UNKNOWN_OP', `${port}.${op}`);
    // F-TIER-1: a tier outside the table would enqueue a row of a type with no handler and no policy (never delivered, answer `queued`); own-property check, `toString` is on the prototype. Checked first: an option error is a 400 even when the peer is healthy.
    if (opts.tier !== undefined && !Object.prototype.hasOwnProperty.call(SEND_DIRECT_TIERS, opts.tier)) throw new PortError(400, 'INVALID_INPUT', 'invalid sendDirect tier');
    if (opDef.mutating && !opts.idempotencyKey) throw new PortError(400, 'IDEMPOTENCY_KEY_REQUIRED', `${port}.${op} is state-changing`);
    if (!isOpRemote(port, op, this.env)) {
      const body = JSON.stringify(wire(input ?? {}));
      let hash: string;
      try { hash = opDef.hashBody ? opDef.hashBody(JSON.parse(body), body, { secret: portSecrets(this.env)[0], idempotencyKey: opts.idempotencyKey }) : bodyHash(body); } catch (e) { throw toPortError(e); }
      const receivedAtMs = Date.now(); // LOCAL has no relative header: the deadline is the default cap
      const r = await execIdempotent(this.store, `${port}.${op}`, opDef.mutating ? opts.idempotencyKey : undefined, hash, async () => this.registry.get(port, op)(JSON.parse(body), { port, op, idempotencyKey: opts.idempotencyKey, remote: false, receivedAtMs, deadlineAtMs: portDeadlineAt(undefined, receivedAtMs) }), opDef.idempotency?.(JSON.parse(body)));
      return r.body;
    }
    try {
      return await this.transport.call(def, op, input, opts.idempotencyKey);
    } catch (e) {
      if (e instanceof PortUnavailableError && opDef.durable && opts.queue !== false && opts.idempotencyKey && this.outbox && this.prisma) {
        await this.outbox.enqueue(this.prisma, tierEnqueueInput(port, op, opts.tier, wire(input ?? {}), opts.idempotencyKey));
        return { queued: true, reason: e.code };
      }
      throw e;
    }
  }
}
