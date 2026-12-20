import { createHash } from 'node:crypto';
import { PassportSdkError } from '../sdk/errors';
import { validate } from '../sdk/schema';
import { FORBIDDEN_PAYLOAD_KEYS, resolveHubEvent, type HubEventDef, type MessageClass } from './hub-events';

export type HubStatus = 'PENDING' | 'DELIVERED' | 'SUPPRESSED' | 'SUPERSEDED' | 'DEAD_LETTER' | 'DISCARDED';
export interface HubEventRow {
  id: string; type: string; schemaVersion: string; producer: string; orgRef: string; recipientRef: string; entityRef: string; revision: number;
  dedupeKey: string; correlationId: string; payload: Record<string, unknown>; messageClass: MessageClass; status: HubStatus; reason: string | null;
  attempts: number; nextAttemptAt: number; locale: string | null; channel: string | null; createdAt: number; updatedAt: number; deadLetterReview: { by: string; action: 'REPLAY' | 'DISCARD'; at: number } | null;
}
export interface HubDeliveryRow { id: string; eventId: string; attempt: number; channel: string; outcome: 'SENT_TO_SINK' | 'FAILED_RETRYABLE' | 'FAILED_PERMANENT'; at: number; costNotionalMinor: number; costCentre: string; error: string | null }

export interface HubStore {
  insertIfAbsent(row: HubEventRow): Promise<{ inserted: boolean; row: HubEventRow }>;
  get(id: string): Promise<HubEventRow | null>;
  findByEntity(orgRef: string, type: string, recipientRef: string, entityRef: string): Promise<HubEventRow[]>;
  update(id: string, patch: Partial<HubEventRow>): Promise<HubEventRow>;
  /** Atomic lease so two workers never deliver the same row; false when someone else holds it or it is no longer due. */
  claim(id: string, now: number, leaseMs: number): Promise<boolean>;
  due(now: number, limit: number): Promise<HubEventRow[]>;
  deadLetters(limit: number): Promise<HubEventRow[]>;
  addDelivery(d: HubDeliveryRow): Promise<void>;
  deliveries(eventId: string): Promise<HubDeliveryRow[]>;
  /** deliveries to one recipient in a window, for frequency caps (counted per class) */
  recentSent(recipientRef: string, messageClass: MessageClass, since: number): Promise<number>;
}

/** Ports to the existing systems. Production binds them to ps-04 consent, the channel adapters and market config; tests bind synthetic ones. */
export interface RecipientDirectory { resolve(recipientRef: string): Promise<{ channel: 'SMS' | 'WHATSAPP' | 'EMAIL' | 'PUSH'; addressRef: string; locale: string; sharedWithSubjects: string[]; verifiedOwner: boolean; marketCode: string; quietHours?: { startHour: number; endHour: number; utcOffsetMinutes: number }; preferredChannel?: 'SMS' | 'WHATSAPP' | 'EMAIL' | 'PUSH'; revoked: boolean } | null> }
export interface ConsentCheck { contactAllowed(recipientRef: string, cls: 'SERVICE' | 'MARKETING', orgRef: string): Promise<'ALLOW' | 'NOT_CONSENTED' | 'REVOKED'> }
export interface MessageSink { readonly name: string; deliver(m: { deliveryKey: string; channel: string; addressRef: string; locale: string; template: string; lockScreenText: string; messageClass: MessageClass; correlationId: string }): Promise<{ ok: true } | { ok: false; retryable: boolean; error: string }> }
export interface HubClock { now(): number }

/** Fixed lock-screen and preview strings. They never contain payload values, names, results, amounts or service names. */
export const LOCK_SCREEN: Record<string, Record<'ar' | 'en' | 'fr' | 'es', string>> = {
  generic: { en: 'You have a new notification in Kiorly', ar: 'لديك إشعار جديد في كيورلي', fr: 'Vous avez une nouvelle notification Kiorly', es: 'Tiene una nueva notificación de Kiorly' },
  security: { en: 'Security notice in Kiorly. Open the app to review', ar: 'تنبيه أمني في كيورلي. افتح التطبيق للمراجعة', fr: "Avis de sécurité Kiorly. Ouvrez l'app pour vérifier", es: 'Aviso de seguridad de Kiorly. Abra la app para revisar' },
};
export const lockScreenFor = (cls: MessageClass, locale: string): string => LOCK_SCREEN[cls === 'SECURITY' ? 'security' : 'generic'][(['ar', 'en', 'fr', 'es'].includes(locale) ? locale : 'en') as 'ar' | 'en' | 'fr' | 'es'];

const hasForbiddenKey = (o: unknown): string | null => {
  if (!o || typeof o !== 'object') return null;
  for (const [k, v] of Object.entries(o as Record<string, unknown>)) { if ((FORBIDDEN_PAYLOAD_KEYS as readonly string[]).includes(k)) return k; const n = hasForbiddenKey(v); if (n) return n; }
  return null;
};
export const dedupeKeyOf = (d: HubEventDef, p: Record<string, unknown>): string => createHash('sha256').update(`${d.type}|${d.dedupeFields.map((f) => String(p[f] ?? '')).join('|')}|r${p.revision}`).digest('hex').slice(0, 40);

export interface PublishInput { type: string; producer: string; schemaVersion?: string; payload: Record<string, unknown>; correlationId?: string; at: number; idFn: () => string }
export type PublishResult = { status: 'ACCEPTED'; id: string; type: string } | { status: 'DUPLICATE'; id: string } | { status: 'STALE_IGNORED'; id: string; currentRevision: number } | { status: 'ACCEPTED_SUPERSEDING'; id: string; superseded: string[] };

/** Durable publication: validate, normalise alias to canonical, enforce producer and minimal payload, dedupe across products, order corrections by revision. */
export async function publishEvent(store: HubStore, i: PublishInput): Promise<PublishResult> {
  const def = resolveHubEvent(i.type);
  if (!def) throw new PassportSdkError('VALIDATION_FAILED', { message: `Unknown event ${i.type}` });
  if ((i.schemaVersion ?? def.schemaVersion) !== def.schemaVersion) throw new PassportSdkError('UNSUPPORTED_CONTRACT_VERSION', { details: { event: def.type, supported: [def.schemaVersion] } });
  if (!def.producers.includes(i.producer)) throw new PassportSdkError('FORBIDDEN', { message: `${i.producer} may not produce ${def.type}` });
  const forbidden = hasForbiddenKey(i.payload); if (forbidden) throw new PassportSdkError('VALIDATION_FAILED', { message: `Payload key not allowed in a Hub event: ${forbidden}` });
  const v = validate(def.payload, i.payload); if (v.length) throw new PassportSdkError('VALIDATION_FAILED', { details: v });
  const p = i.payload as Record<string, string | number>; const rev = Number(p.revision);
  const siblings = await store.findByEntity(String(p.orgRef), def.type, String(p.recipientRef), String(p.entityRef));
  const newest = siblings.reduce((m, r) => Math.max(m, r.revision), 0);
  const dk = dedupeKeyOf(def, i.payload);
  const row: HubEventRow = { id: i.idFn(), type: def.type, schemaVersion: def.schemaVersion, producer: i.producer, orgRef: String(p.orgRef), recipientRef: String(p.recipientRef), entityRef: String(p.entityRef), revision: rev, dedupeKey: dk, correlationId: i.correlationId ?? i.idFn(), payload: i.payload, messageClass: def.messageClass, status: 'PENDING', reason: null, attempts: 0, nextAttemptAt: i.at, locale: null, channel: null, createdAt: i.at, updatedAt: i.at, deadLetterReview: null };
  if (rev < newest) { const cur = siblings.find((s) => s.revision === newest)!; return { status: 'STALE_IGNORED', id: cur.id, currentRevision: newest }; }
  const ins = await store.insertIfAbsent(row);
  if (!ins.inserted) return { status: 'DUPLICATE', id: ins.row.id };
  const superseded: string[] = [];
  for (const s of siblings) if (s.revision < rev && s.status === 'PENDING') { await store.update(s.id, { status: 'SUPERSEDED', reason: `superseded by revision ${rev}`, updatedAt: i.at }); superseded.push(s.id); }
  return superseded.length ? { status: 'ACCEPTED_SUPERSEDING', id: row.id, superseded } : { status: 'ACCEPTED', id: row.id, type: def.type };
}

export interface HubConfig { frequencyCaps: Record<MessageClass, { max: number; windowMs: number }>; costNotionalMinor: Record<string, number> }
export const DEFAULT_HUB_CONFIG: HubConfig = {
  frequencyCaps: { TRANSACTIONAL: { max: 20, windowMs: 86_400_000 }, SECURITY: { max: 50, windowMs: 86_400_000 }, PROMOTIONAL: { max: 1, windowMs: 7 * 86_400_000 } },
  costNotionalMinor: { SMS: 25, WHATSAPP: 15, EMAIL: 1, PUSH: 0 },
};
export interface HubDeps { store: HubStore; directory: RecipientDirectory; consent: ConsentCheck; sink: MessageSink; clock: HubClock; idFn: () => string; config?: HubConfig; producerRegistry?: never }

const inQuiet = (now: number, q: { startHour: number; endHour: number; utcOffsetMinutes: number }): boolean => {
  const h = new Date(now + q.utcOffsetMinutes * 60_000).getUTCHours();
  return q.startHour > q.endHour ? h >= q.startHour || h < q.endHour : h >= q.startHour && h < q.endHour;
};
const nextQuietEnd = (now: number, q: { startHour: number; endHour: number; utcOffsetMinutes: number }): number => { let t = now; while (inQuiet(t, q)) t += 15 * 60_000; return t; };

export type DeliverOutcome = 'DELIVERED' | 'SUPPRESSED' | 'DEFERRED' | 'RETRY_SCHEDULED' | 'DEAD_LETTER' | 'SKIPPED';
/**
 * Deliver one event. Every gate is rechecked NOW (consent, revocation, shared address, quiet hours, frequency) so a delivery that waited in a queue
 * or in dead letter never sends on stale authority. The sink call is keyed by event id so replay can never produce a second message.
 */
export async function deliverOne(d: HubDeps, id: string): Promise<DeliverOutcome> {
  const cfg = d.config ?? DEFAULT_HUB_CONFIG; const now = d.clock.now();
  const ev = await d.store.get(id); if (!ev || ev.status !== 'PENDING') return 'SKIPPED';
  if (!(await d.store.claim(id, now, 120_000))) return 'SKIPPED';
  const def = resolveHubEvent(ev.type)!;
  const suppress = async (reason: string): Promise<DeliverOutcome> => { await d.store.update(id, { status: 'SUPPRESSED', reason, updatedAt: now }); return 'SUPPRESSED'; };
  const rec = await d.directory.resolve(ev.recipientRef);
  if (!rec) return suppress('RECIPIENT_UNKNOWN');
  if (rec.revoked) return suppress('RECIPIENT_REVOKED');
  const c = await d.consent.contactAllowed(ev.recipientRef, def.consentClass, ev.orgRef);
  if (c === 'REVOKED') return suppress('CONSENT_REVOKED'); if (c === 'NOT_CONSENTED') return suppress('NO_CONSENT_FOR_CLASS');
  if (rec.sharedWithSubjects.length > 1 && !rec.verifiedOwner) return suppress('SHARED_ADDRESS_NO_VERIFIED_OWNER');
  if (rec.quietHours && !def.urgent && def.messageClass !== 'SECURITY' && inQuiet(now, rec.quietHours)) { await d.store.update(id, { nextAttemptAt: nextQuietEnd(now, rec.quietHours), reason: 'QUIET_HOURS', updatedAt: now }); return 'DEFERRED'; }
  const cap = cfg.frequencyCaps[ev.messageClass];
  if ((await d.store.recentSent(ev.recipientRef, ev.messageClass, now - cap.windowMs)) >= cap.max) {
    if (ev.messageClass === 'PROMOTIONAL') return suppress('FREQUENCY_CAP');
    await d.store.update(id, { nextAttemptAt: now + 3_600_000, reason: 'FREQUENCY_CAP_DEFER', updatedAt: now }); return 'DEFERRED';
  }
  const channel = rec.preferredChannel ?? rec.channel; const locale = ['ar', 'en', 'fr', 'es'].includes(rec.locale) ? rec.locale : 'en';
  const attempt = ev.attempts + 1;
  const r = await d.sink.deliver({ deliveryKey: `${ev.id}`, channel, addressRef: rec.addressRef, locale, template: ev.type, lockScreenText: lockScreenFor(ev.messageClass, locale), messageClass: ev.messageClass, correlationId: ev.correlationId }).catch((e: unknown) => ({ ok: false as const, retryable: true, error: e instanceof Error ? e.message : 'sink error' }));
  const centre = `${ev.producer}/${ev.orgRef}/${ev.type}`;
  if (r.ok) {
    await d.store.addDelivery({ id: d.idFn(), eventId: id, attempt, channel, outcome: 'SENT_TO_SINK', at: now, costNotionalMinor: cfg.costNotionalMinor[channel] ?? 0, costCentre: centre, error: null });
    await d.store.update(id, { status: 'DELIVERED', attempts: attempt, locale, channel, reason: null, updatedAt: now }); return 'DELIVERED';
  }
  await d.store.addDelivery({ id: d.idFn(), eventId: id, attempt, channel, outcome: r.retryable ? 'FAILED_RETRYABLE' : 'FAILED_PERMANENT', at: now, costNotionalMinor: 0, costCentre: centre, error: r.error.slice(0, 200) });
  if (!r.retryable || attempt >= def.failure.maxAttempts) { await d.store.update(id, { status: 'DEAD_LETTER', attempts: attempt, reason: r.retryable ? 'RETRIES_EXHAUSTED' : 'PERMANENT_FAILURE', updatedAt: now }); return 'DEAD_LETTER'; }
  await d.store.update(id, { attempts: attempt, nextAttemptAt: now + (def.failure.backoffMs[attempt - 1] ?? def.failure.backoffMs.at(-1)!), reason: 'RETRY', updatedAt: now }); return 'RETRY_SCHEDULED';
}
export async function runDue(d: HubDeps, limit = 50): Promise<Record<DeliverOutcome, number>> {
  const out: Record<DeliverOutcome, number> = { DELIVERED: 0, SUPPRESSED: 0, DEFERRED: 0, RETRY_SCHEDULED: 0, DEAD_LETTER: 0, SKIPPED: 0 };
  for (const e of await d.store.due(d.clock.now(), limit)) out[await deliverOne(d, e.id)]++;
  return out;
}
/** Dead-letter review: a person replays or discards. Replay re-queues the SAME event (same sink key) and every gate is rechecked on the next run. */
export async function reviewDeadLetter(d: HubDeps, id: string, reviewer: string, action: 'REPLAY' | 'DISCARD'): Promise<HubEventRow> {
  const e = await d.store.get(id); if (!e || e.status !== 'DEAD_LETTER') throw new PassportSdkError('NOT_FOUND');
  const now = d.clock.now();
  return d.store.update(id, action === 'REPLAY' ? { status: 'PENDING', attempts: 0, nextAttemptAt: now, reason: 'REPLAY_REQUESTED', deadLetterReview: { by: reviewer, action, at: now }, updatedAt: now } : { status: 'DISCARDED', reason: 'DISCARDED_BY_REVIEW', deadLetterReview: { by: reviewer, action, at: now }, updatedAt: now });
}
