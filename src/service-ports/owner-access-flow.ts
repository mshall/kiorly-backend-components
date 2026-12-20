import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import type { Prisma } from '@kiorly/prisma-client';
import type { PrismaService } from '../prisma/prisma.service';
import type { OwnerZone } from './owner-port-catalogue';
import type { OwnerAccessCompensationStep, OwnerAccessOutbox } from './owner-access-outbox';

/**
 * DS-5f non-transaction-bound flow for the typed owner access ports (PROVIDER_OWNED_ACCESS / MARKETPLACE_OWNED_ACCESS).
 *
 * A caller transaction cannot span two services. When the access port is remote (its REMOTE flag is ON), a call site that passes its local transaction
 * client to the port still runs inside the local database transaction; only the owner-port writes are executed as idempotent intents against the owning
 * service (one idempotency key per write, retried by the transport with the same key). To keep the local rollback meaningful, the remote port registers
 * a compensating inverse for every applied write it can express with the owner's allow-listed operations (update / updateMany / delete / deleteMany),
 * and this flow runs those compensations in reverse order when the local transaction does not commit. A write whose inverse is not expressible (for
 * example create on a delegate whose access allow-list has no delete) is logged as "no port-level compensation" and stays applied.
 *
 * When the flow is given a durable outbox (OwnerClientsModule wires one whenever the remote owner ports exist), every write first records its intent and
 * compensation plan in the local OwnerAccessIntent table (root client, so it survives the local rollback and a process crash), and the local transaction
 * marks the flow's intents COMMITTED atomically with the local state change. A rollback compensates the recorded rows through the outbox; a crash leaves
 * them PENDING for OwnerAccessOutbox.drain(), which retries the recorded inverse calls with the same idempotency keys. Without the outbox (every flag
 * OFF, or a flow constructed without one) the original in-memory best-effort compensation is unchanged.
 *
 * Default OFF: OwnerClientsModule is added by the service entry points only when a port is remote; with every flag off the @Optional() flow is absent
 * and every call site keeps its original `prisma.$transaction(...)` (the local access binding executes inside that same transaction).
 */
export const OWNER_ACCESS_FLOW = Symbol('OWNER_ACCESS_FLOW');

export interface OwnerAccessIntentDraft {
  intentKey: string;
  zone: OwnerZone;
  delegate: string;
  op: string;
  /** Inverse calls computed BEFORE the remote write (empty when the inverse needs the owner's answer, see attachSteps). */
  compensations: OwnerAccessCompensationStep[];
  uncompensated: string[];
}

export interface OwnerAccessScope {
  readonly id: string;
  /** True when the flow persists its intents in the durable outbox. */
  readonly durable: boolean;
  /** One idempotency key per write intent of this logical operation (the transport retries with the same key). */
  nextIntentKey(delegate: string, op: string): string;
  /** Register the inverse of an applied write; it runs only when the local transaction does not commit. */
  compensate(label: string, run: () => Promise<unknown>): void;
  /** Record an applied write whose inverse is not expressible through the owner port's allow-listed operations. */
  uncompensated(label: string): void;
  /** Durably record the write intent + compensation plan BEFORE the remote write (no-op without an outbox). Rejects => do not write remotely. */
  recordIntent(draft: OwnerAccessIntentDraft): Promise<void>;
  /** Attach inverse calls that needed the owner's answer (a create id) to the already recorded intent. */
  attachSteps(intentKey: string, compensations: OwnerAccessCompensationStep[], uncompensated: string[]): Promise<void>;
}

class FlowScope implements OwnerAccessScope {
  readonly id = randomUUID();
  private seq = 0;
  private readonly seqByKey = new Map<string, number>();
  readonly compensations: Array<{ label: string; run: () => Promise<unknown> }> = [];
  readonly unavailable: string[] = [];
  recorded = 0;
  constructor(readonly tx: object, private readonly outbox: OwnerAccessOutbox | undefined, private readonly resolveAfter: Date | undefined) {}
  get durable(): boolean { return !!this.outbox; }
  nextIntentKey(delegate: string, op: string): string {
    this.seq += 1;
    const key = `${this.id}:${this.seq}:${delegate}.${op}`;
    this.seqByKey.set(key, this.seq);
    return key;
  }
  compensate(label: string, run: () => Promise<unknown>): void { this.compensations.push({ label, run }); }
  uncompensated(label: string): void { this.unavailable.push(label); }
  async recordIntent(draft: OwnerAccessIntentDraft): Promise<void> {
    if (!this.outbox) return;
    await this.outbox.record({
      flowId: this.id,
      seq: this.seqByKey.get(draft.intentKey) ?? this.seq,
      intentKey: draft.intentKey,
      zone: draft.zone,
      delegate: draft.delegate,
      op: draft.op,
      compensations: draft.compensations,
      uncompensated: draft.uncompensated,
      resolveAfter: this.resolveAfter ?? new Date(),
    });
    this.recorded += 1;
  }
  async attachSteps(intentKey: string, compensations: OwnerAccessCompensationStep[], uncompensated: string[]): Promise<void> {
    if (!this.outbox) return;
    await this.outbox.attachSteps(intentKey, compensations, uncompensated);
  }
}

/** Scope of the caller transaction `tx` while it runs inside OwnerAccessFlow. Undefined for any transaction the flow did not start. */
const scopes = new WeakMap<object, OwnerAccessScope>();
export function ownerAccessScope(tx: unknown): OwnerAccessScope | undefined {
  return tx !== null && (typeof tx === 'object' || typeof tx === 'function') ? scopes.get(tx as object) : undefined;
}

type TxCapable = Pick<PrismaService, '$transaction'>;
type TxOptions = { maxWait?: number; timeout?: number };

/** Runs `fn` inside the local transaction. With a remote owner port the owner writes inside `fn` are idempotent intents whose compensations run if the local transaction rejects. */
export async function runOwnerAccessFlow<T>(flow: OwnerAccessFlow, prisma: TxCapable, fn: (tx: Prisma.TransactionClient) => Promise<T>, options?: TxOptions): Promise<T> {
  let scope: FlowScope | undefined;
  try {
    const body = async (tx: Prisma.TransactionClient) => {
      scope = new FlowScope(tx as unknown as object, flow.outbox, flow.outbox?.resolveAfter(options?.timeout));
      scopes.set(scope.tx, scope);
      const result = await fn(tx);
      // Marks this flow's durable intents COMMITTED on the caller's transaction client: atomic with the local state change (a rollback/commit failure
      // leaves them PENDING, so the rollback path or the drain compensates them). No-op without the outbox or without a recorded intent.
      if (scope.recorded > 0) await flow.outbox?.commit(tx, scope.id);
      return result;
    };
    return await (options ? prisma.$transaction(body, options) : prisma.$transaction(body));
  } catch (e) {
    if (scope) await flow.compensate(scope);
    throw e;
  } finally {
    if (scope) scopes.delete(scope.tx);
  }
}

/** Call-site helper: uses the flow only when it is injected (a remote port is configured), otherwise the caller's original local transaction. */
export function runOwnerAccessTx<T>(flow: OwnerAccessFlow | undefined, prisma: TxCapable, fn: (tx: Prisma.TransactionClient) => Promise<T>, options?: TxOptions): Promise<T> {
  return flow ? runOwnerAccessFlow(flow, prisma, fn, options) : options ? prisma.$transaction(fn, options) : prisma.$transaction(fn);
}

/** Nest provider bound by OwnerClientsModule (only when a port is remote). Compensations are best-effort and logged; the original error is always rethrown. */
export class OwnerAccessFlow {
  private readonly log = new Logger('OwnerAccessFlow');
  constructor(readonly outbox?: OwnerAccessOutbox) {}
  async compensate(scope: OwnerAccessScope): Promise<void> {
    const list = (scope as FlowScope).compensations ?? [];
    const unavailable = (scope as FlowScope).unavailable ?? [];
    if (this.outbox && scope.durable) {
      // Durable path: the persisted rows are the source of truth (they are what a worker would drain after a crash); a failed row is retried by the drain.
      let tally = { compensated: 0, failed: 0, dead: 0 };
      try {
        tally = await this.outbox.compensateFlow(scope.id);
      } catch (e) {
        this.log.error(`owner-access durable compensation pass failed: ${(e as Error)?.message ?? String(e)}`);
      }
      for (const label of unavailable) this.log.warn(`owner-access write has no port-level compensation and stays applied after rollback: ${label}`);
      if (list.length || unavailable.length || tally.compensated || tally.failed || tally.dead) {
        this.log.warn(`owner-access flow rolled back: compensated ${tally.compensated}, failed ${tally.failed}, dead ${tally.dead}, unavailable ${unavailable.length}`);
      }
      return;
    }
    for (const c of list.slice().reverse()) {
      try {
        await c.run();
        this.log.warn(`owner-access compensation applied: ${c.label}`);
      } catch (e) {
        this.log.error(`owner-access compensation failed: ${c.label}: ${(e as Error)?.message ?? String(e)}`);
      }
    }
    for (const label of unavailable) this.log.warn(`owner-access write has no port-level compensation and stays applied after rollback: ${label}`);
    if (list.length || unavailable.length) this.log.warn(`owner-access flow rolled back: compensated ${list.length}, unavailable ${unavailable.length}`);
  }
}
