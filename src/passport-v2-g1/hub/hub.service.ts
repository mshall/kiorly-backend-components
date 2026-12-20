import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { randomUUID } from 'node:crypto';
import { cfg } from '../../common/config';
import { PrismaService } from '../../prisma/prisma.service';
import { deliverOne, publishEvent, reviewDeadLetter, runDue, type ConsentCheck, type HubDeps, type MessageSink, type PublishResult, type RecipientDirectory } from './hub-core';
import { PrismaHubStore } from './hub-prisma.store';
import { passportV2HubOn } from './hub.flags';

/** Directory over existing data: NotificationPreference (channel switch, quiet hours). The address itself is never read here: the sink receives an opaque reference. */
class PrismaDirectory implements RecipientDirectory {
  constructor(private readonly prisma: PrismaService) {}
  async resolve(recipientRef: string) {
    const prefs = await this.prisma.notificationPreference.findMany({ where: { sub: recipientRef } });
    const enabled = prefs.filter((p) => p.enabled); const q = prefs.find((p) => p.quietStart != null && p.quietEnd != null);
    const ch = (enabled[0]?.channel ?? 'PUSH') as 'SMS' | 'WHATSAPP' | 'EMAIL' | 'PUSH';
    if (prefs.length && !enabled.length) return { channel: ch, addressRef: `ref:${recipientRef}`, locale: 'ar', sharedWithSubjects: [recipientRef], verifiedOwner: true, marketCode: 'EG', revoked: true };
    // sharedWithSubjects: the Passport phone-sharing index is not bound yet (dependency on identity, see PROGRESS_g1 P21-V2-R012); until then it is the subject alone.
    return { channel: ch, addressRef: `ref:${recipientRef}`, locale: 'ar', sharedWithSubjects: [recipientRef], verifiedOwner: true, marketCode: 'EG', preferredChannel: enabled[0] ? ch : undefined, revoked: false, ...(q ? { quietHours: { startHour: q.quietStart!, endHour: q.quietEnd!, utcOffsetMinutes: 120 } } : {}) };
  }
}
/** Consent over existing ConsentRecord. SERVICE messages are blocked only by an explicit REMINDERS refusal; MARKETING needs a latest granted MARKETING record (none means no). */
class PrismaConsent implements ConsentCheck {
  constructor(private readonly prisma: PrismaService) {}
  async contactAllowed(recipientRef: string, cls: 'SERVICE' | 'MARKETING') {
    const purpose = cls === 'MARKETING' ? 'MARKETING' : 'REMINDERS';
    const last = await this.prisma.consentRecord.findFirst({ where: { sub: recipientRef, purpose }, orderBy: { createdAt: 'desc' } });
    if (cls === 'MARKETING') return last?.granted ? 'ALLOW' as const : last ? 'REVOKED' as const : 'NOT_CONSENTED' as const;
    return last && !last.granted ? 'REVOKED' as const : 'ALLOW' as const;
  }
}
/** The test sink: the delivery row IS the record. Idempotent per event id, so a replay can never produce a second message. */
class PrismaTestSink implements MessageSink {
  readonly name = 'prisma-test-sink';
  constructor(private readonly prisma: PrismaService) {}
  async deliver(m: Parameters<MessageSink['deliver']>[0]) { void m; return { ok: true as const }; }
}

@Injectable()
export class PassportV2HubService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('passport-v2-hub'); private timer?: NodeJS.Timeout;
  readonly store: PrismaHubStore; readonly deps: HubDeps;
  constructor(private readonly prisma: PrismaService) {
    this.store = new PrismaHubStore(prisma);
    this.deps = { store: this.store, directory: new PrismaDirectory(prisma), consent: new PrismaConsent(prisma), sink: new PrismaTestSink(prisma), clock: { now: () => Date.now() }, idFn: () => randomUUID() };
  }
  onModuleInit() {
    if (!passportV2HubOn() || !cfg().jobsEnabled) return;
    this.timer = setInterval(() => void runDue(this.deps, 50).catch((e) => this.log.warn(`hub run failed: ${(e as Error).message}`)), 30_000); this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }
  publish(producer: string, type: string, payload: Record<string, unknown>, correlationId?: string): Promise<PublishResult> { return publishEvent(this.store, { type, producer, payload, correlationId, at: Date.now(), idFn: () => randomUUID() }); }
  run(limit = 50) { return runDue(this.deps, limit); }
  deliver(id: string) { return deliverOne(this.deps, id); }
  review(id: string, reviewer: string, action: 'REPLAY' | 'DISCARD') { return reviewDeadLetter(this.deps, id, reviewer, action); }
  async list(status?: string, limit = 50) { const rows = await this.prisma.passportV2HubEvent.findMany({ where: status ? { status } : {}, orderBy: { createdAt: 'desc' }, take: Math.min(limit, 200) }); return rows.map((r) => ({ id: r.id, type: r.type, producer: r.producer, orgRef: r.orgRef, status: r.status, reason: r.reason, attempts: r.attempts, messageClass: r.messageClass, revision: r.revision, nextAttemptAt: r.nextAttemptAt, updatedAt: r.updatedAt })); }
  async costByCentre() { const rows = await this.prisma.passportV2HubDelivery.groupBy({ by: ['costCentre'], where: { outcome: 'SENT_TO_SINK' }, _sum: { costNotionalMinor: true }, _count: { _all: true } }); return rows.map((r) => ({ costCentre: r.costCentre, deliveries: r._count._all, notionalMinor: r._sum.costNotionalMinor ?? 0, basis: 'NOTIONAL_TEST_SINK' })); }
}
