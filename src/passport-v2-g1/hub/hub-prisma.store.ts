import type { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../../prisma/prisma.service';
import type { HubDeliveryRow, HubEventRow, HubStatus, HubStore } from './hub-core';
import type { MessageClass } from './hub-events';

type Row = Awaited<ReturnType<PrismaService['passportV2HubEvent']['findUniqueOrThrow']>>;
const toRow = (r: Row): HubEventRow => ({ id: r.id, type: r.type, schemaVersion: r.schemaVersion, producer: r.producer, orgRef: r.orgRef, recipientRef: r.recipientRef, entityRef: r.entityRef, revision: r.revision, dedupeKey: r.dedupeKey, correlationId: r.correlationId, payload: r.payload as Record<string, unknown>, messageClass: r.messageClass as MessageClass, status: r.status as HubStatus, reason: r.reason, attempts: r.attempts, nextAttemptAt: r.nextAttemptAt.getTime(), locale: r.locale, channel: r.channel, createdAt: r.createdAt.getTime(), updatedAt: r.updatedAt.getTime(), deadLetterReview: r.reviewBy && r.reviewAction && r.reviewAt ? { by: r.reviewBy, action: r.reviewAction as 'REPLAY' | 'DISCARD', at: r.reviewAt.getTime() } : null });
const d = (ms: number) => new Date(ms);

/** Postgres store. insertIfAbsent relies on the unique dedupeKey index, so two products publishing the same occurrence at once yield one row. */
export class PrismaHubStore implements HubStore {
  constructor(private readonly prisma: PrismaService) {}
  async insertIfAbsent(row: HubEventRow) {
    try {
      const c = await this.prisma.passportV2HubEvent.create({ data: { id: row.id, type: row.type, schemaVersion: row.schemaVersion, producer: row.producer, orgRef: row.orgRef, recipientRef: row.recipientRef, entityRef: row.entityRef, revision: row.revision, dedupeKey: row.dedupeKey, correlationId: row.correlationId, payload: row.payload as Prisma.InputJsonValue, messageClass: row.messageClass, status: row.status, nextAttemptAt: d(row.nextAttemptAt), createdAt: d(row.createdAt) } });
      return { inserted: true, row: toRow(c) };
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') return { inserted: false, row: toRow(await this.prisma.passportV2HubEvent.findUniqueOrThrow({ where: { dedupeKey: row.dedupeKey } })) };
      throw e;
    }
  }
  async get(id: string) { const r = await this.prisma.passportV2HubEvent.findUnique({ where: { id } }); return r ? toRow(r) : null; }
  async findByEntity(orgRef: string, type: string, recipientRef: string, entityRef: string) { return (await this.prisma.passportV2HubEvent.findMany({ where: { orgRef, type, recipientRef, entityRef } })).map(toRow); }
  async update(id: string, p: Partial<HubEventRow>) {
    const data: Prisma.PassportV2HubEventUpdateInput = {};
    if (p.status !== undefined) data.status = p.status; if (p.reason !== undefined) data.reason = p.reason; if (p.attempts !== undefined) data.attempts = p.attempts;
    if (p.nextAttemptAt !== undefined) data.nextAttemptAt = d(p.nextAttemptAt); if (p.locale !== undefined) data.locale = p.locale; if (p.channel !== undefined) data.channel = p.channel;
    if (p.deadLetterReview !== undefined) { data.reviewBy = p.deadLetterReview?.by ?? null; data.reviewAction = p.deadLetterReview?.action ?? null; data.reviewAt = p.deadLetterReview ? d(p.deadLetterReview.at) : null; }
    return toRow(await this.prisma.passportV2HubEvent.update({ where: { id }, data }));
  }
  /** Atomic lease: only one worker moves a PENDING row whose time has come. */
  async claim(id: string, now: number, leaseMs: number) { return (await this.prisma.passportV2HubEvent.updateMany({ where: { id, status: 'PENDING', nextAttemptAt: { lte: d(now) } }, data: { nextAttemptAt: d(now + leaseMs) } })).count === 1; }
  async due(now: number, limit: number) { return (await this.prisma.passportV2HubEvent.findMany({ where: { status: 'PENDING', nextAttemptAt: { lte: d(now) } }, orderBy: { nextAttemptAt: 'asc' }, take: limit })).map(toRow); }
  async deadLetters(limit: number) { return (await this.prisma.passportV2HubEvent.findMany({ where: { status: 'DEAD_LETTER' }, orderBy: { updatedAt: 'asc' }, take: limit })).map(toRow); }
  async addDelivery(x: HubDeliveryRow) { await this.prisma.passportV2HubDelivery.create({ data: { id: x.id, eventId: x.eventId, attempt: x.attempt, channel: x.channel, outcome: x.outcome, at: d(x.at), costNotionalMinor: x.costNotionalMinor, costCentre: x.costCentre, error: x.error } }); }
  async deliveries(eventId: string) { return (await this.prisma.passportV2HubDelivery.findMany({ where: { eventId }, orderBy: { attempt: 'asc' } })).map((r) => ({ id: r.id, eventId: r.eventId, attempt: r.attempt, channel: r.channel, outcome: r.outcome as HubDeliveryRow['outcome'], at: r.at.getTime(), costNotionalMinor: r.costNotionalMinor, costCentre: r.costCentre, error: r.error })); }
  async recentSent(recipientRef: string, cls: MessageClass, since: number) { return this.prisma.passportV2HubDelivery.count({ where: { outcome: 'SENT_TO_SINK', at: { gte: d(since) }, event: { recipientRef, messageClass: cls } } }); }
}
