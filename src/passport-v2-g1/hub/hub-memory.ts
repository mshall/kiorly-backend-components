import type { HubDeliveryRow, HubEventRow, HubStore, MessageSink } from './hub-core';
import type { MessageClass } from './hub-events';

export class MemoryHubStore implements HubStore {
  events = new Map<string, HubEventRow>(); private deliveriesList: HubDeliveryRow[] = [];
  async insertIfAbsent(row: HubEventRow) { const ex = [...this.events.values()].find((e) => e.dedupeKey === row.dedupeKey); if (ex) return { inserted: false, row: ex }; this.events.set(row.id, { ...row }); return { inserted: true, row }; }
  async get(id: string) { const r = this.events.get(id); return r ? { ...r } : null; }
  async findByEntity(orgRef: string, type: string, recipientRef: string, entityRef: string) { return [...this.events.values()].filter((e) => e.orgRef === orgRef && e.type === type && e.recipientRef === recipientRef && e.entityRef === entityRef).map((e) => ({ ...e })); }
  async update(id: string, patch: Partial<HubEventRow>) { const r = this.events.get(id); if (!r) throw new Error('missing'); Object.assign(r, patch); return { ...r }; }
  async claim(id: string, now: number, leaseMs: number) { const r = this.events.get(id); if (!r || r.status !== 'PENDING' || r.nextAttemptAt > now) return false; r.nextAttemptAt = now + leaseMs; return true; }
  async due(now: number, limit: number) { return [...this.events.values()].filter((e) => e.status === 'PENDING' && e.nextAttemptAt <= now).sort((a, b) => a.nextAttemptAt - b.nextAttemptAt).slice(0, limit).map((e) => ({ ...e })); }
  async deadLetters(limit: number) { return [...this.events.values()].filter((e) => e.status === 'DEAD_LETTER').slice(0, limit).map((e) => ({ ...e })); }
  async addDelivery(d: HubDeliveryRow) { this.deliveriesList.push(d); }
  async deliveries(eventId: string) { return this.deliveriesList.filter((d) => d.eventId === eventId); }
  async recentSent(recipientRef: string, cls: MessageClass, since: number) { return this.deliveriesList.filter((d) => d.outcome === 'SENT_TO_SINK' && d.at >= since && this.events.get(d.eventId)?.recipientRef === recipientRef && this.events.get(d.eventId)?.messageClass === cls).length; }
}
/** Test sink: records, never sends. Idempotent on deliveryKey so a replay cannot create a second message. Can simulate a provider outage. */
export class RecordingSink implements MessageSink {
  readonly name = 'test-sink'; sent: Parameters<MessageSink['deliver']>[0][] = []; outage: { retryable: boolean } | null = null; private keys = new Set<string>();
  async deliver(m: Parameters<MessageSink['deliver']>[0]) {
    if (this.outage) return { ok: false as const, retryable: this.outage.retryable, error: 'provider outage (simulated)' };
    if (!this.keys.has(m.deliveryKey)) { this.keys.add(m.deliveryKey); this.sent.push(m); }
    return { ok: true as const };
  }
}
