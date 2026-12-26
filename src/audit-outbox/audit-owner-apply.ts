import { AuditProfileName, AUDIT_OWNER_CONSUMER, AUDIT_RECORDED_EVENT, parseAuditEvent } from './audit-event.contract';
import type { DatabaseName } from '../common/consumer-inputs';
import { Prisma } from '@kiorly/prisma-client';
import type { XdbEvent } from '../outbox/outbox-public';

/** Structural view of the subscribe seam of CrossDbEvents (so the owner side needs no Nest instance in tests). */
export interface AuditSubscriber {
  subscribe(sub: { type: string; consumer: string; db: DatabaseName; handler: (tx: any, event: XdbEvent) => Promise<void> }): void;
}

/**
 * Owner side apply. Runs inside consumeOnce's transaction on the OWNER database. Never assigns id or createdAt: the row is exactly what the
 * producer wrote, inserted with ON CONFLICT (id) DO NOTHING, so a replay, a redelivery or a purged inbox row cannot create a second row.
 * The owner applies the profile it is configured for (default `tenant`); an event of the other profile is rejected, never coerced.
 * A payload that fails validation throws: the outbox retries and surfaces it; a poison event is never skipped silently.
 */
export async function applyAuditEvent(tx: any, event: XdbEvent, profile?: AuditProfileName): Promise<{ inserted: number }> {
  const row = parseAuditEvent(event.data, profile);
  // actor profile (generated Prisma client): a JS null on a Json? column is stored as the JSON value null, not SQL NULL. Map it to Prisma.DbNull so the owner row equals what the producer wrote. The tenant path is unchanged.
  const data = profile === 'actor' && (row as { metadata: unknown }).metadata === null ? { ...row, metadata: Prisma.DbNull } : row;
  const r = await tx.auditLog.createMany({ data: [data], skipDuplicates: true });
  return { inserted: Number(r?.count ?? 0) };
}

export function registerAuditOwner(crossDb: AuditSubscriber, opts: { ownerDb: DatabaseName; consumer?: string; profile?: AuditProfileName }): void {
  crossDb.subscribe({
    type: AUDIT_RECORDED_EVENT, consumer: opts.consumer ?? AUDIT_OWNER_CONSUMER, db: opts.ownerDb,
    handler: async (tx, event) => { await applyAuditEvent(tx, event, opts.profile); },
  });
}
