import { Injectable, OnModuleInit } from '@nestjs/common';
import { CrossDbEvents, XdbEvent } from './cross-db-events';
import { DATABASE_NAMES } from '../../prisma/data-split/data-split-config';
import { DbClient } from '../../prisma/data-split/data-clients';
import { DatabaseName } from '../../common/consumer-inputs';

export const REPLICA_EVENT = 'xdb.replica.changed';
export const REPLICA_CONSUMER = 'replica';

export interface ReplicaChange {
  model: string; // source model name, e.g. "Provider"
  recordId: string;
  /** Monotonic per record. Older versions are ignored, so reordering and redelivery are harmless. Default: the current time in ms. */
  version?: number;
  /** The fields the other side may read. Keep it to what the port contract names (no secrets, no clinical data). */
  data?: Record<string, unknown> | null;
  deleted?: boolean;
}
export interface ReplicaPayload { model: string; recordId: string; version: number; data: Record<string, unknown> | null; deleted: boolean }

/**
 * Event-fed read replica (resolution READ_REPLICA in boundaries/data-split-access.json). The owner calls publishChange() in the same transaction as its write;
 * each target database applies the change to its own ReplicaRecord row. Readers call get(); they never join the replica with local tables.
 */
@Injectable()
export class ReplicaService implements OnModuleInit {
  constructor(private readonly events: CrossDbEvents) {}

  onModuleInit() {
    for (const db of DATABASE_NAMES) this.events.subscribe<ReplicaPayload>({ type: REPLICA_EVENT, consumer: REPLICA_CONSUMER, db, handler: async (tx, ev) => { await this.apply(tx, ev); } });
  }

  publishChange(ownerClient: DbClient, sourceDb: DatabaseName, targets: DatabaseName[], c: ReplicaChange) {
    const version = c.version ?? Date.now();
    const data: ReplicaPayload = { model: c.model, recordId: c.recordId, version, data: c.deleted ? null : (c.data ?? null), deleted: !!c.deleted };
    return this.events.publish(ownerClient, { type: REPLICA_EVENT, aggregateType: `replica:${c.model}`, aggregateId: c.recordId, data, sourceDb, targets, dedupeKey: `replica:${c.model}:${c.recordId}:${version}` });
  }

  /** Apply one change inside the consumer's transaction. A version that is not newer than the stored one is skipped. */
  async apply(tx: any, ev: XdbEvent<ReplicaPayload>): Promise<'APPLIED' | 'STALE'> {
    const p = ev.data;
    const created = await tx.replicaRecord.createMany({ data: [{ model: p.model, recordId: p.recordId, sourceDb: ev.sourceDb, version: BigInt(p.version), payload: (p.data ?? {}) as never, deleted: p.deleted }], skipDuplicates: true });
    if (created.count === 1) return 'APPLIED';
    const upd = await tx.replicaRecord.updateMany({ where: { model: p.model, recordId: p.recordId, version: { lt: BigInt(p.version) } }, data: { sourceDb: ev.sourceDb, version: BigInt(p.version), payload: (p.data ?? {}) as never, deleted: p.deleted } });
    return upd.count === 1 ? 'APPLIED' : 'STALE';
  }

  async get<T = Record<string, unknown>>(client: DbClient, model: string, recordId: string): Promise<{ data: T; version: number } | null> {
    const r = await (client as any).replicaRecord.findUnique({ where: { model_recordId: { model, recordId } } });
    if (!r || r.deleted) return null;
    return { data: r.payload as T, version: Number(r.version) };
  }
}
