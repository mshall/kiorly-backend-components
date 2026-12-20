import { deliverOne, publishEvent, reviewDeadLetter, runDue, type ConsentCheck, type HubDeps, type RecipientDirectory } from './hub-core';
import { HUB_EVENTS, HUB_EVENT_TYPES, resolveHubEvent } from './hub-events';
import { MemoryHubStore, RecordingSink } from './hub-memory';

const T0 = Date.UTC(2026, 11, 18, 12, 0, 0); // 12:00 UTC
let n = 0; const idFn = () => `id_${++n}`;
type Rec = Awaited<ReturnType<RecipientDirectory['resolve']>>;
const mk = (over: { rec?: Partial<NonNullable<Rec>>; consent?: ConsentCheck['contactAllowed']; now?: { v: number } } = {}) => {
  const store = new MemoryHubStore(); const sink = new RecordingSink(); const clock = over.now ?? { v: T0 };
  const base: NonNullable<Rec> = { channel: 'SMS', addressRef: 'addr_1', locale: 'ar', sharedWithSubjects: ['sub_1'], verifiedOwner: true, marketCode: 'EG', revoked: false, ...over.rec };
  const deps: HubDeps = { store, sink, idFn, clock: { now: () => clock.v }, directory: { resolve: async () => base }, consent: { contactAllowed: over.consent ?? (async () => 'ALLOW') } };
  return { store, sink, deps, clock };
};
const p = (o: Record<string, unknown> = {}) => ({ orgRef: 'org_a', recipientRef: 'sub_1', entityRef: 'ent_1', revision: 1, ...o });
const pub = (m: ReturnType<typeof mk>, type: string, payload: Record<string, unknown>, producer = 'LAB') => publishEvent(m.store, { type, producer, payload, at: m.clock.v, idFn });

describe('Messaging Hub events (s21)', () => {
  it('defines all thirteen canonical events with producer, schema version, purpose, dedupe key and failure policy', () => {
    expect(HUB_EVENT_TYPES).toEqual(['patient.invited', 'passport.activated', 'patient.link.requested', 'patient.link.confirmed', 'consent.requested', 'consent.revoked', 'document.available', 'appointment.confirmed', 'payment.received', 'referral.completed', 'result.released', 'followup.due', 'marketplace.invitation.available']);
    for (const d of HUB_EVENTS) { expect(d.schemaVersion).toBe('1'); expect(d.producers.length).toBeGreaterThan(0); expect(d.purpose.length).toBeGreaterThan(10); expect(d.dedupeFields.length).toBeGreaterThan(0); expect(d.failure.maxAttempts).toBeGreaterThan(0); expect(d.consumer).toBe('MESSAGING_HUB'); }
    expect(resolveHubEvent('APPOINTMENT_CONFIRMED')?.type).toBe('appointment.confirmed');
    expect(resolveHubEvent('PatientConsentRevoked')?.type).toBe('consent.revoked');
    expect(resolveHubEvent('LabResultReleased')?.type).toBe('result.released');
    expect(resolveHubEvent('marketplace.invitation.available')?.messageClass).toBe('PROMOTIONAL');
  });
  it('rejects unknown events, foreign producers, unsupported schema versions, unknown fields and clinical or contact keys', async () => {
    const m = mk();
    await expect(pub(m, 'nope', p())).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(pub(m, 'result.released', p({ resultRef: 'r1' }), 'PHARMACY')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(publishEvent(m.store, { type: 'result.released', producer: 'LAB', schemaVersion: '9', payload: p({ resultRef: 'r1' }), at: T0, idFn })).rejects.toMatchObject({ code: 'UNSUPPORTED_CONTRACT_VERSION' });
    await expect(pub(m, 'result.released', p({ resultRef: 'r1', phone: '+201000000001' }))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(pub(m, 'result.released', p({ resultRef: 'r1', value: '5.2' }))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    await expect(pub(m, 'result.released', p({ resultRef: 'r1', extra: 1 }))).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
  });
  it('dedupes duplicated cross-product events and delivers once', async () => {
    const m = mk(); const a = await pub(m, 'result.released', p({ resultRef: 'r1' }), 'LAB'); const b = await pub(m, 'LabResultReleased', p({ resultRef: 'r1' }), 'RADIOLOGY');
    expect(a.status).toBe('ACCEPTED'); expect(b).toMatchObject({ status: 'DUPLICATE' });
    expect(await runDue(m.deps)).toMatchObject({ DELIVERED: 1 }); expect(m.sink.sent).toHaveLength(1);
  });
  it('handles out-of-order correction: a stale revision is ignored, a newer one supersedes a pending older one', async () => {
    const m = mk(); const r1 = await pub(m, 'appointment.confirmed', p({ startsAt: '2026-12-20T10:00:00Z', revision: 1 }), 'CLINIC');
    const r3 = await pub(m, 'appointment.confirmed', p({ startsAt: '2026-12-21T10:00:00Z', revision: 3 }), 'CLINIC');
    expect(r3).toMatchObject({ status: 'ACCEPTED_SUPERSEDING', superseded: [(r1 as { id: string }).id] });
    const r2 = await pub(m, 'appointment.confirmed', p({ startsAt: '2026-12-20T12:00:00Z', revision: 2 }), 'CLINIC');
    expect(r2).toMatchObject({ status: 'STALE_IGNORED', currentRevision: 3 });
    await runDue(m.deps); expect(m.sink.sent).toHaveLength(1); expect((await m.store.get((r1 as { id: string }).id))?.status).toBe('SUPERSEDED');
  });
  it('rechecks consent at delivery: a revoked recipient and revoked consent suppress', async () => {
    const m1 = mk({ rec: { revoked: true } }); await pub(m1, 'result.released', p({ resultRef: 'r1' })); expect(await runDue(m1.deps)).toMatchObject({ SUPPRESSED: 1 }); expect(m1.sink.sent).toHaveLength(0);
    let state: 'ALLOW' | 'REVOKED' = 'ALLOW'; const m2 = mk({ consent: async () => state }); const e = await pub(m2, 'document.available', p({ documentRef: 'd1' }), 'CLINIC'); state = 'REVOKED';
    expect(await deliverOne(m2.deps, (e as { id: string }).id)).toBe('SUPPRESSED'); expect((await m2.store.get((e as { id: string }).id))?.reason).toBe('CONSENT_REVOKED'); expect(m2.sink.sent).toHaveLength(0);
  });
  it('holds sensitive events on a shared phone without a verified owner, and sends when the owner is verified', async () => {
    const shared = mk({ rec: { sharedWithSubjects: ['sub_1', 'sub_2'], verifiedOwner: false } }); await pub(shared, 'result.released', p({ resultRef: 'r1' }));
    expect(await runDue(shared.deps)).toMatchObject({ SUPPRESSED: 1 }); expect([...shared.store.events.values()][0].reason).toBe('SHARED_ADDRESS_NO_VERIFIED_OWNER');
    const owner = mk({ rec: { sharedWithSubjects: ['sub_1', 'sub_2'], verifiedOwner: true } }); await pub(owner, 'result.released', p({ resultRef: 'r1' })); expect(await runDue(owner.deps)).toMatchObject({ DELIVERED: 1 });
  });
  it('keeps promotional separate: needs marketing consent, one per week, and is never sent without it', async () => {
    const no = mk({ consent: async (_r, cls) => (cls === 'MARKETING' ? 'NOT_CONSENTED' : 'ALLOW') }); await pub(no, 'marketplace.invitation.available', p({ invitationRef: 'i1' }), 'MARKETPLACE');
    expect(await runDue(no.deps)).toMatchObject({ SUPPRESSED: 1 }); expect(no.sink.sent).toHaveLength(0);
    const yes = mk(); await pub(yes, 'marketplace.invitation.available', p({ invitationRef: 'i1' }), 'MARKETPLACE'); await pub(yes, 'marketplace.invitation.available', p({ invitationRef: 'i2', entityRef: 'ent_2' }), 'MARKETPLACE');
    expect(await runDue(yes.deps)).toMatchObject({ DELIVERED: 1, SUPPRESSED: 1 });
    expect([...yes.store.events.values()].find((e) => e.status === 'SUPPRESSED')?.reason).toBe('FREQUENCY_CAP');
  });
  it('defers non-urgent messages in quiet hours and sends security notices anyway', async () => {
    const quiet = { startHour: 22, endHour: 8, utcOffsetMinutes: 120 }; const now = { v: Date.UTC(2026, 11, 18, 21, 0, 0) }; // 23:00 local
    const m = mk({ rec: { quietHours: quiet }, now }); const a = await pub(m, 'followup.due', p({ dueOn: '2026-12-25' }), 'CLINIC'); const b = await pub(m, 'consent.revoked', p({ grantRef: 'g1', entityRef: 'ent_9' }), 'PASSPORT');
    expect(await runDue(m.deps)).toMatchObject({ DEFERRED: 1, DELIVERED: 1 });
    const later = (await m.store.get((a as { id: string }).id))!; expect(later.reason).toBe('QUIET_HOURS'); expect(later.nextAttemptAt).toBeGreaterThanOrEqual(Date.UTC(2026, 11, 19, 6, 0, 0));
    now.v = later.nextAttemptAt; expect(await runDue(m.deps)).toMatchObject({ DELIVERED: 1 }); expect((await m.store.get((b as { id: string }).id))?.status).toBe('DELIVERED');
  });
  it('retries a provider outage with backoff, dead-letters after the limit, and replay after review is safe (one message)', async () => {
    const m = mk(); m.sink.outage = { retryable: true }; const e = await pub(m, 'payment.received', p({ paymentRef: 'pay1' }), 'KIORLY_PAY'); const id = (e as { id: string }).id;
    for (let i = 0; i < 5; i++) { await runDue(m.deps); m.clock.v += 3_700_000; }
    const row = (await m.store.get(id))!; expect(row.status).toBe('DEAD_LETTER'); expect(row.attempts).toBe(5); expect(m.sink.sent).toHaveLength(0);
    expect((await m.store.deliveries(id)).every((d) => d.outcome === 'FAILED_RETRYABLE')).toBe(true);
    await expect(reviewDeadLetter(m.deps, 'missing', 'rev1', 'REPLAY')).rejects.toMatchObject({ code: 'NOT_FOUND' });
    m.sink.outage = null; await reviewDeadLetter(m.deps, id, 'rev1', 'REPLAY'); await runDue(m.deps); await runDue(m.deps);
    expect(m.sink.sent).toHaveLength(1); expect((await m.store.get(id))?.status).toBe('DELIVERED'); expect((await m.store.get(id))?.deadLetterReview?.by).toBe('rev1');
  });
  it('replay rechecks consent: a dead letter replayed after revocation is suppressed, not sent', async () => {
    let c: 'ALLOW' | 'REVOKED' = 'ALLOW'; const m = mk({ consent: async () => c }); m.sink.outage = { retryable: false };
    const e = await pub(m, 'result.released', p({ resultRef: 'r1' })); const id = (e as { id: string }).id; await runDue(m.deps); expect((await m.store.get(id))?.status).toBe('DEAD_LETTER');
    c = 'REVOKED'; m.sink.outage = null; await reviewDeadLetter(m.deps, id, 'rev1', 'REPLAY'); await runDue(m.deps);
    expect((await m.store.get(id))?.status).toBe('SUPPRESSED'); expect(m.sink.sent).toHaveLength(0);
  });
  it('discarding a dead letter is final; lock-screen text carries no payload values; cost is attributed per product, organisation and event', async () => {
    const m = mk(); await pub(m, 'result.released', p({ resultRef: 'secret-ref-123' })); await runDue(m.deps);
    const s = m.sink.sent[0]; expect(s.lockScreenText).not.toMatch(/secret-ref|result|نتيجة|resultat/i); expect(s.lockScreenText.length).toBeGreaterThan(5);
    const d = await m.store.deliveries([...m.store.events.keys()][0]); expect(d[0]).toMatchObject({ costNotionalMinor: 25, costCentre: 'LAB/org_a/result.released' });
    const dl = mk(); dl.sink.outage = { retryable: false }; const e = await pub(dl, 'followup.due', p({ dueOn: '2026-12-25' }), 'CLINIC'); await runDue(dl.deps);
    await reviewDeadLetter(dl.deps, (e as { id: string }).id, 'rev1', 'DISCARD'); expect((await dl.store.get((e as { id: string }).id))?.status).toBe('DISCARDED'); expect(await runDue(dl.deps)).toMatchObject({ DELIVERED: 0 });
  });
  it('uses the recipient locale and preferred channel', async () => {
    const m = mk({ rec: { locale: 'fr', channel: 'SMS', preferredChannel: 'WHATSAPP' } }); await pub(m, 'passport.activated', p(), 'PASSPORT'); await runDue(m.deps);
    expect(m.sink.sent[0]).toMatchObject({ channel: 'WHATSAPP', locale: 'fr' }); expect(m.sink.sent[0].lockScreenText).toMatch(/Kiorly/);
  });
});
