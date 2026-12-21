import { inboxRunner } from '@kiorly/engines';
import { decryptField, encryptField } from '../common/crypto';
import { Prisma } from '@kiorly/prisma-client';
import type { PrismaService } from '../prisma/prisma.service';

type Rec = inboxRunner.InboxRecord;

/**
 * G-P1-05: Postgres InboxStore for the shared @kiorly/engines inbox runner. The webhook route uses `run` (its effects are idempotent by their own
 * natural keys and run in their own transactions), so `applyOnce` is the store-level claim only. The envelope is stored encrypted.
 */
export class WebhookInboxStore implements inboxRunner.InboxStore<undefined> {
  constructor(private readonly prisma: PrismaService) {}

  private rec(r: { orgId: string; consumer: string; eventId: string; eventType: string; state: string; attempts: number; nextAttemptAt: Date; lastError: string | null; payloadEnc: string }): Rec {
    return { orgId: r.orgId, consumer: r.consumer, eventId: r.eventId, eventType: r.eventType, state: r.state as Rec['state'], attempts: r.attempts, nextAttemptAt: r.nextAttemptAt, lastError: r.lastError, payload: JSON.parse(decryptField(r.payloadEnc)) };
  }
  async find(_orgId: string, consumer: string, eventId: string): Promise<Rec | null> {
    const r = await this.prisma.inboundEventInbox.findUnique({ where: { consumer_eventId: { consumer, eventId } } });
    return r ? this.rec(r) : null;
  }
  async save(rec: Rec): Promise<void> {
    const data = { state: rec.state, attempts: rec.attempts, nextAttemptAt: rec.nextAttemptAt, lastError: rec.lastError?.slice(0, 500) ?? null };
    await this.prisma.inboundEventInbox.upsert({ where: { consumer_eventId: { consumer: rec.consumer, eventId: rec.eventId } }, update: data, create: { ...data, orgId: rec.orgId, consumer: rec.consumer, eventId: rec.eventId, eventType: rec.eventType, payloadEnc: encryptField(JSON.stringify(rec.payload ?? null)) } });
  }
  async applyOnce(e: inboxRunner.InboxEventIn, prev: Rec | null, attempts: number, handler: (tx: undefined) => Promise<unknown>) {
    try {
      if (prev) { const c = await this.prisma.inboundEventInbox.updateMany({ where: { consumer: e.consumer, eventId: e.eventId, state: 'FAILED', attempts: prev.attempts }, data: { state: 'PROCESSED', attempts } }); if (!c.count) return { status: 'DUPLICATE' as const }; }
      else await this.prisma.inboundEventInbox.create({ data: { orgId: e.orgId, consumer: e.consumer, eventId: e.eventId, eventType: e.eventType, state: 'PROCESSED', attempts, payloadEnc: encryptField(JSON.stringify(e.payload ?? null)) } });
    } catch (err) { if (this.isDuplicateError(err)) return { status: 'DUPLICATE' as const }; throw err; }
    try { return { status: 'APPLIED' as const, result: await handler(undefined) }; }
    catch (err) { // roll the claim back (no shared transaction: the effects own theirs)
      if (prev) await this.prisma.inboundEventInbox.updateMany({ where: { consumer: e.consumer, eventId: e.eventId }, data: { state: prev.state, attempts: prev.attempts } });
      else await this.prisma.inboundEventInbox.deleteMany({ where: { consumer: e.consumer, eventId: e.eventId } });
      throw err;
    }
  }
  async resetDead(orgId: string, consumer: string, eventIds: string[]): Promise<number> {
    const r = await this.prisma.inboundEventInbox.updateMany({ where: { orgId, consumer, eventId: { in: eventIds }, state: 'DEAD' }, data: { state: 'FAILED', attempts: 0, nextAttemptAt: new Date(), lastError: null } });
    return r.count;
  }
  isDuplicateError(err: unknown) { return err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002'; }
}
