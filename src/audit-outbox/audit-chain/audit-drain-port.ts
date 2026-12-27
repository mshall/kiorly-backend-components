import { Injectable, Module, Optional, type OnModuleInit } from '@nestjs/common';
import { isPortServed } from '../../common/ports/port-config';
import { PrismaService } from '../../prisma/prisma.service';
import { PortError, type PortCallContext, type PortHandler } from '../../service-ports/port-contract';
import { PortRegistry } from '../../service-ports/port-registry';
import { ServicePortsModule } from '../../service-ports/service-ports.module';
import { auditDrainState, isValidAuditDrainState, type AuditChainDrainClient, type AuditDrainProducer } from '../../outbox/audit-chain/audit-chain-drain';
import type { AuditPendingDrain } from '../../outbox/audit-chain/audit-chain-contract';

/**
 * P12-30-B producer drain port: the audit-chain owner asks EVERY registered audit producer for its UNBOUNDED non-SENT audit-event state.
 *
 * This is the owner-pull side of the P12-30 drain gate (`AuditDrainGate`), over the existing signed service-ports (HMAC, nonce, caller allow-list, per-call
 * timeout): port `audit-drain`, callee `MARKETPLACE` (the producer zone), ONE read-only op `state`. Default OFF, like every port:
 *  - the owner's composition sets `SEPARATION_PORT_AUDIT_DRAIN_REMOTE=true` and calls `clients.get('audit-drain').state({})` through `remoteAuditDrainProducer`
 *    (either directly or in-process when both live in one process);
 *  - the producer process mounts `AuditDrainPortModule` and serves the op only with `SEPARATION_PORT_AUDIT_DRAIN_SERVE=true` (PortServerController answers
 *    404 PORT_NOT_SERVED otherwise; the handler itself is registered on the PortRegistry so the LOCAL in-process adapter also works).
 *
 * Nothing about a checkpoint travels here: the input is the empty object (refused otherwise), the answer is exactly `{ pending, dead, oldest }` from the real
 * `auditDrainState` SQL (same predicate as `auditPendingBefore`, no end-of-day bound; DEAD included; `oldest` canonical UTC ISO or null when any pending row has
 * a missing/unreadable createdAt). Fail closed on every axis: a malformed input is a typed 400; a query failure, empty result or unusable count is the typed 503
 * AUDIT_DRAIN_UNAVAILABLE; a malformed/widened answer on the owner side rejects in the producer's `state()` (never coerced to 0), so the gate returns
 * `DRAIN_UNAVAILABLE` and the owner seal writes NO checkpoint and NO seal row.
 */
export const AUDIT_DRAIN_PORT_NAME = 'audit-drain' as const;
export const AUDIT_DRAIN_PORT_OP = 'state' as const;

export const AUDIT_DRAIN_ERROR = {
  /** The producer could not read its own outbox state (query failure, empty result, unusable count). 503 = unavailable at the owner gate. */
  UNAVAILABLE: 'AUDIT_DRAIN_UNAVAILABLE',
} as const;

/** The only wire input: the empty plain object. Anything else (a claimed count, a producer name, an array, a prototype-bearing object) is refused. */
export function assertAuditDrainPortInput(input: unknown): asserts input is Record<string, never> {
  if (typeof input !== 'object' || input === null || Array.isArray(input) || Object.getPrototypeOf(input) !== Object.prototype || Reflect.ownKeys(input).length !== 0) {
    throw new PortError(400, 'INVALID_INPUT', 'audit-drain.state takes the empty object only');
  }
}

/**
 * Producer-side handler of `audit-drain.state`: runs the real unbounded `auditDrainState` read against the producer's (extended or plain) Prisma client and
 * returns exactly `{ pending, dead, oldest }`. Registered on the PortRegistry in `onModuleInit`. Serving without a PortRegistry fails loud at start-up.
 */
@Injectable()
export class AuditDrainPortHandlers implements OnModuleInit {
  constructor(private readonly prisma: PrismaService, @Optional() private readonly registry?: PortRegistry) {}

  handler(): PortHandler {
    return async (input: unknown, _ctx?: PortCallContext): Promise<AuditPendingDrain> => {
      assertAuditDrainPortInput(input);
      try {
        const s = await auditDrainState(this.prisma as unknown as AuditChainDrainClient);
        if (!isValidAuditDrainState(s)) throw new Error('auditDrainState returned an unusable state');
        return { pending: s.pending, dead: s.dead, oldest: s.oldest === null ? null : new Date(s.oldest).toISOString() };
      } catch (e) {
        if (e instanceof PortError) throw e;
        throw new PortError(503, AUDIT_DRAIN_ERROR.UNAVAILABLE, 'audit drain state could not be read on this producer');
      }
    };
  }

  onModuleInit(): void {
    if (!this.registry) {
      if (isPortServed(AUDIT_DRAIN_PORT_NAME)) throw new Error('SEPARATION_PORT_AUDIT_DRAIN_SERVE=true but no PortRegistry is available to AuditDrainPortHandlers: import ServicePortsModule next to AuditDrainPortModule');
      return;
    }
    this.registry.register(AUDIT_DRAIN_PORT_NAME, AUDIT_DRAIN_PORT_OP, this.handler());
  }
}

/**
 * Producer-side module: provides + exports `AuditDrainPortHandlers` and imports the existing ServicePortsModule so the handler registers on the app's ONE
 * PortRegistry. It adds no controller, no route, no schema and no write; the port itself is served only when `SEPARATION_PORT_AUDIT_DRAIN_SERVE=true`.
 */
@Module({ imports: [ServicePortsModule], providers: [AuditDrainPortHandlers], exports: [AuditDrainPortHandlers] })
export class AuditDrainPortModule {}

/** Minimal shape of the signed audit-drain port client the owner composition resolves from `PortClients.get('audit-drain')`. */
export interface AuditDrainPortClient {
  state(input?: Record<string, never>): Promise<unknown>;
}

export interface RemoteAuditDrainProducerOptions {
  /** Per-call client timeout override (tests only; the port def's 2500 ms timeout is used by the real transport). */
  timeoutMs?: number;
}

/**
 * Owner-side `AuditDrainProducer` over the signed `audit-drain` port: one registered producer, named for the gate diagnostics (`unavailableProducers`), whose
 * `state()` is a remote read of that producer's outbox. `client` is the audited service's `PortClients.get('audit-drain')` (REMOTE via
 * `SEPARATION_PORT_AUDIT_DRAIN_REMOTE=true`) or the same shape in a test/in-process composition.
 *
 * Fail closed: the answer must be a plain object with EXACTLY `{ pending, dead, oldest }` (non-negative integers, dead <= pending, oldest null or a parseable
 * date); anything else — widened, missing, negative, fractional, unparseable, an array or a primitive — rejects. A client rejection propagates untouched. The
 * gate then reports DRAIN_UNAVAILABLE for this producer and the seal writes nothing. This adapter never retries, never defaults to 0 and never writes.
 */
export function remoteAuditDrainProducer(name: string, client: AuditDrainPortClient): AuditDrainProducer {
  if (typeof name !== 'string' || name.trim() === '') throw new Error('remoteAuditDrainProducer: name is required');
  if (!client || typeof client !== 'object' || typeof client.state !== 'function') throw new Error('remoteAuditDrainProducer: client.state() is required');
  const producerName = name.trim();
  return {
    name: producerName,
    state: async (): Promise<AuditPendingDrain> => {
      const raw: unknown = await client.state({});
      if (!isValidAuditDrainState(raw)) throw new Error(`audit-drain.state: malformed or unusable answer from producer ${producerName}`);
      const keys = Object.keys(raw);
      if (keys.length !== 3 || !keys.includes('pending') || !keys.includes('dead') || !keys.includes('oldest')) {
        throw new Error(`audit-drain.state: malformed answer shape from producer ${producerName}`);
      }
      const oldest = raw.oldest === null ? null : new Date(raw.oldest).toISOString();
      return { pending: raw.pending, dead: raw.dead, oldest };
    },
  };
}
