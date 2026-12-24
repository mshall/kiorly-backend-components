import { Injectable, Logger } from '@nestjs/common';
import { cfg } from '../common/config';
import { outboundFetch } from '../common/outbound-http';
import { signKiorlyRequest } from '../common/hmac';

import { KiorlyHttpError, KiorlyTransientError } from '../common/clinic-link';
export { KiorlyHttpError, KiorlyTransientError };

export interface VisitAddressPayload { district: string; line1?: string; building?: string; floor?: string; flat?: string; landmark?: string; lat?: number; lng?: number }

interface Req { method: string; path: string; query?: Record<string, string | number | undefined>; body?: unknown; idempotencyKey?: string; clinicId?: string; /** W172: call the Clinic `/direct/v1` API with the provider's own DIRECT_SITE credential (own base URL, own circuit per clinic). */ direct?: boolean }

/** 503 answers that mean "busy" or "paused on purpose", not "sick clinic": they are retryable but never count toward the circuit breaker (W8 promotion busy; W172 direct pause and busy). */
const NOT_A_FAILURE_503 = new Set(['PROMOTION_RESERVE_BUSY', 'CLINIC_PAUSED', 'CLINIC_SYSTEM_BUSY']);

const FAIL_THRESHOLD = 5;
const OPEN_MS = 30_000;

/** HMAC client for Kiorly marketplace API with a circuit breaker per clinic (KX-09 §05). */
@Injectable()
export class KiorlyClient {
  private readonly log = new Logger('kiorly');
  private breakers = new Map<string, { fails: number; openUntil: number }>();

  isCircuitOpen(clinicId: string): boolean {
    const b = this.breakers.get(clinicId);
    return !!b && b.openUntil > Date.now();
  }
  resetCircuit(clinicId?: string) {
    clinicId ? this.breakers.delete(clinicId) : this.breakers.clear();
  }
  circuitStates() {
    return [...this.breakers.entries()].map(([clinicId, b]) => ({ clinicId, fails: b.fails, open: b.openUntil > Date.now(), openUntil: b.openUntil > Date.now() ? new Date(b.openUntil) : null }));
  }

  private record(clinicId: string | undefined, ok: boolean) {
    if (!clinicId) return;
    const b = this.breakers.get(clinicId) ?? { fails: 0, openUntil: 0 };
    if (ok) this.breakers.delete(clinicId);
    else {
      b.fails++;
      if (b.fails >= FAIL_THRESHOLD) b.openUntil = Date.now() + OPEN_MS;
      this.breakers.set(clinicId, b);
    }
  }

  async request<T = any>(r: Req): Promise<{ status: number; data: T }> {
    // W172: the direct channel keeps its own circuit per clinic, so a paused or failing direct site never opens the Marketplace circuit of the same clinic (and the reverse).
    const bk = r.clinicId ? (r.direct ? `direct:${r.clinicId}` : r.clinicId) : undefined;
    if (bk && this.isCircuitOpen(bk) && r.method !== 'GET') throw new KiorlyTransientError('circuit open', 'CIRCUIT_OPEN');
    const c = cfg();
    const baseUrl = r.direct ? c.kiorlyDirectBaseUrl : c.kiorlyBaseUrl;
    const clientKey = r.direct ? c.kiorlyDirectClientKey : c.kiorlyClientKey;
    const clientSecret = r.direct ? c.kiorlyDirectClientSecret : c.kiorlyClientSecret;
    if (r.direct && (!baseUrl || !clientKey || !clientSecret)) throw new Error('Direct channel is not configured (KIORLY_DIRECT_BASE_URL, KIORLY_DIRECT_CLIENT_KEY, KIORLY_DIRECT_CLIENT_SECRET)'); // fail closed, never fall back to the Marketplace credential
    const base = baseUrl.replace(/\/$/, '');
    const qs = r.query ? '?' + new URLSearchParams(Object.entries(r.query).filter(([, v]) => v !== undefined).map(([k, v]) => [k, String(v)])).toString() : '';
    const url = `${base}${r.path}${qs}`;
    const body = r.body === undefined ? undefined : JSON.stringify(r.body);
    const signed = signKiorlyRequest({ clientKey, clientSecret, method: r.method, path: new URL(url).pathname, body });
    const headers: Record<string, string> = { ...signed.headers, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (r.idempotencyKey) headers['idempotency-key'] = r.idempotencyKey;
    let res: Response;
    try {
      res = await outboundFetch(url, { method: r.method, headers, body, signal: AbortSignal.timeout(c.kiorlyTimeoutMs) });
    } catch (e) {
      this.record(bk, false);
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new KiorlyTransientError(timeout ? 'timeout' : `network: ${(e as Error).message}`, timeout ? 'TIMEOUT' : 'NETWORK');
    }
    const text = await res.text();
    let data: any;
    try { data = text ? JSON.parse(text) : undefined; } catch { data = { raw: text.slice(0, 200) }; }
    if (res.status >= 500 || res.status === 429) {
      // a promotion that is busy with a flood of reserves is not a sick clinic: it must not count toward the circuit breaker that guards bookings (W8 integration)
      if (!(res.status === 503 && NOT_A_FAILURE_503.has(data?.code))) this.record(bk, false);
      const ra = Number(res.headers.get('retry-after') ?? data?.retryAfterSeconds);
      throw new KiorlyTransientError(`HTTP ${res.status}`, 'HTTP_5XX', res.status, typeof data?.code === 'string' ? data.code : undefined, Number.isFinite(ra) && ra > 0 ? ra : undefined);
    }
    this.record(bk, true);
    if (res.status >= 400) throw new KiorlyHttpError(res.status, data?.code ?? data?.message?.code, data);
    return { status: res.status, data: data as T };
  }

  // ── typed commands (KX-09 §03) ──
  listProviders(q: { updatedSince?: string; page?: number; pageSize?: number }) {
    return this.request<{ items: any[]; page: number; pageSize: number; total: number }>({ method: 'GET', path: '/providers', query: q });
  }
  /** v2.3 (KX-09 §03): `serviceLocation=HOME&district=<code>[&lat&lng]` for home visits; 422 OUT_OF_COVERAGE when the district is not covered. */
  slots(clinicId: string, q: { clinicianId: string; typeId: string; from: string; to: string; serviceLocation?: string; district?: string; lat?: number; lng?: number }) {
    return this.request<any>({ method: 'GET', path: `/clinics/${encodeURIComponent(clinicId)}/slots`, query: q, clinicId });
  }
  /** `visitAddress` is mandatory for HOME visit types (KX-09 §03). It is sent here and nowhere else; never logged. */
  createHold(body: { clinicId: string; clinicianId: string; typeId: string; startsAt: string; endsAt?: string; externalRef: string; market?: string; visitAddress?: VisitAddressPayload }) {
    return this.request<any>({ method: 'POST', path: '/holds', body, clinicId: body.clinicId });
  }
  releaseHold(clinicId: string, holdId: string) {
    return this.request<any>({ method: 'DELETE', path: `/holds/${encodeURIComponent(holdId)}`, clinicId });
  }
  createBooking(idempotencyKey: string, body: Record<string, unknown> & { clinicId: string }) {
    return this.request<any>({ method: 'POST', path: '/bookings', body, idempotencyKey, clinicId: body.clinicId });
  }
  getBooking(ref: string, clinicId?: string) {
    return this.request<any>({ method: 'GET', path: `/bookings/${encodeURIComponent(ref)}`, clinicId });
  }
  /** Slice C (CM12): the patient's own queue position and wait range, anonymous. { available:false } while the clinic's flag is off. */
  getQueueEstimate(ref: string, clinicId?: string) {
    return this.request<any>({ method: 'GET', path: `/bookings/${encodeURIComponent(ref)}/queue-estimate`, clinicId });
  }
  cancelBooking(ref: string, reason: string | undefined, clinicId?: string) {
    return this.request<any>({ method: 'POST', path: `/bookings/${encodeURIComponent(ref)}/cancel`, body: { reason }, clinicId });
  }
  /** P3 draft (kiorly-contracts 1.5.0): POST /marketplace/v1/care-plan-requests, idempotent on requestRef. */
  createCarePlanRequest(body: Record<string, unknown> & { clinicId: string; requestRef: string }) {
    return this.request<any>({ method: 'POST', path: '/care-plan-requests', body, clinicId: body.clinicId });
  }
  /** Visit plans (marketplace, additive): the clinician's free times for a plan, every day of the window, with a suggested selection. */
  carePlanAvailability(body: { clinicId: string; clinicianId: string; typeId: string; plan: Record<string, unknown> }) {
    return this.request<{ timezone: string; location: 'HOME' | 'CLINIC'; plan: { kind: string; from: string; to: string; visitsWanted: number; perWeek: number | null; periodDays: number | null }; days: { date: string; slots: { startsAt: string; endsAt: string }[] }[]; suggestion: string[]; shortfall: number }>({ method: 'POST', path: '/care-plan-availability', body, clinicId: body.clinicId });
  }
  /** Link registry (contracts 1.11.0, marketplace 1.5.0): which organisation owns a link code and whether it is still active. 404 REFERRAL_LINK_NOT_FOUND for an unknown code. */
  referralLink(code: string) {
    return this.request<{ code: string; orgRef: string; clinicRef: string | null; ownerScope: string; channelKind: string; status: 'ACTIVE' | 'PAUSED' | 'REVOKED'; createdAt: string; updatedAt: string; revokedAt: string | null }>({ method: 'GET', path: `/referral-links/${encodeURIComponent(code)}` });
  }
  /** Link registry reconciliation feed: links changed since a timestamp, oldest first. */
  referralLinks(q: { updatedSince?: string; limit?: number; cursor?: string }) {
    return this.request<{ items: Array<{ code: string; orgRef: string; clinicRef: string | null; ownerScope: string; channelKind: string; status: 'ACTIVE' | 'PAUSED' | 'REVOKED'; createdAt: string; updatedAt: string; revokedAt: string | null }>; nextCursor: string | null }>({ method: 'GET', path: '/referral-links', query: q });
  }
  /** GC-2 waitlist (marketplace 1.1.0): the patient joins the clinic's own waitlist; idempotent on `externalRef` (the Kiorly entry id). */
  waitlistJoin(body: { externalRef: string; clinicId: string; clinicianId?: string; typeId?: string; preferredFrom?: string; preferredTo?: string; patient: Record<string, unknown>; marketplaceConsentGranted?: boolean }) {
    return this.request<any>({ method: 'POST', path: '/waitlist', body, clinicId: body.clinicId });
  }
  waitlistLeave(externalRef: string, clinicId?: string) {
    return this.request<any>({ method: 'DELETE', path: `/waitlist/${encodeURIComponent(externalRef)}`, clinicId });
  }
  /** G-P0-03: the patient answers a Clinic-originated WAITLIST_OFFER (the Clinic holds the slot for it). outcome BOOKED carries the appointment id. */
  waitlistOfferRespond(offerId: string, answer: 'accept' | 'decline', clinicId?: string) {
    return this.request<{ offerId: string; outcome: 'BOOKED' | 'UNAVAILABLE' | string; appointmentId: string | null }>({ method: 'POST', path: `/waitlist/offers/${encodeURIComponent(offerId)}/${answer}`, body: {}, clinicId });
  }
  /** RF_PROVIDER_COLLUSION (contracts 1.13.0): keyed staff-phone hashes in, one boolean out. */
  staffPhoneMatch(clinicId: string, hashes: readonly string[]) {
    return this.request<{ match: boolean }>({ method: 'GET', path: '/growth/staff-phone-match', query: { clinicId, hashes: hashes.join(',') }, clinicId });
  }
  rescheduleBooking(ref: string, body: { startsAt: string; endsAt?: string; holdId?: string }, clinicId?: string) {
    return this.request<any>({ method: 'POST', path: `/bookings/${encodeURIComponent(ref)}/reschedule`, body, clinicId });
  }
  depositPaid(ref: string, body: { amount: number; currency: string; paymentRef: string; paidAt?: string; tender?: { cardMinor?: number; patientCreditMinor?: number; sponsoredDiscountMinor?: number } }) {
    return this.request<any>({ method: 'POST', path: `/bookings/${encodeURIComponent(ref)}/deposit-paid`, body });
  }
  depositLinkPaid(token: string, body: { amount: number; currency: string; paymentRef: string; paidAt?: string; tender?: { cardMinor?: number; patientCreditMinor?: number; sponsoredDiscountMinor?: number } }) {
    return this.request<any>({ method: 'POST', path: `/deposit-links/${encodeURIComponent(token)}/paid`, body });
  }
  recordPayout(body: { payoutRef: string; clinicId: string; amount: number; currency: string; paidAt: string; depositPaymentRefs: string[]; commissionDeducted?: number }) {
    return this.request<any>({ method: 'POST', path: '/payouts', body });
  }
  /** COM-1 (additive): Kiorly's commission collection run (status, totals, claims, attempts) so the provider sees the same figures; idempotent on runId, newest `version` wins. */
  recordCommissionCollection(body: Record<string, unknown>, clinicId?: string) {
    return this.request<any>({ method: 'POST', path: '/commission-collections', body, clinicId });
  }
  /** COM-2 (additive): the organisation's effective commission rate, the default, the override and the history (read-only on the provider side); idempotent, newest `version` wins. */
  recordCommissionRate(body: Record<string, unknown>) {
    return this.request<any>({ method: 'POST', path: '/commission-rates', body });
  }
  syncReviews(body: Record<string, unknown>) {
    return this.request<{ accepted?: number; rejected?: { reviewId: string; reason: string }[] }>({ method: 'POST', path: '/reviews/aggregate', body });
  }
  syncProfileViews(body: { clinicId: string; items: { clinicianId: string; date: string; views: number }[] }) {
    return this.request<any>({ method: 'POST', path: '/analytics/profile-views', body });
  }
  /** KNLAB01 (contracts 1.6.0): relay the lab status + sanitized custody (+ secure link on release) of a Nurse-edition hand-off. Idempotent, monotonic on the clinic side. */
  pushLabOrderStatus(orderId: string, body: Record<string, unknown>, clinicId?: string) {
    return this.request<{ applied: boolean; status: string }>({ method: 'POST', path: `/lab-orders/${encodeURIComponent(orderId)}/status`, body, clinicId });
  }
  /** KX-11: mirror the patient's record-share scope consents to Kiorly (clinic patient id from the KiorlyPatientLink). */
  upsertRecordShareConsents(kiorlyPatientId: string, consents: { scope: string; granted: boolean }[], clinicId?: string) {
    return this.request<any>({ method: 'POST', path: `/patients/${encodeURIComponent(kiorlyPatientId)}/consents`, body: { consents }, clinicId });
  }
  /** Org onboarding import (contracts 1.7.0 draft): idempotent per item.idempotencyKey; the clinic tags every created row with the batch id so it can be rolled back. */
  importRecords(batchId: string, body: { orgId: string; orgName?: string; entity: string; items: unknown[] }) {
    return this.request<{ results: Array<{ sourceKey: string; targetId: string }> }>({ method: 'POST', path: `/imports/${encodeURIComponent(batchId)}/records`, body, idempotencyKey: `imp-chunk:${batchId}:${body.entity}:${(body.items as any[])[0]?.idempotencyKey ?? ''}` });
  }
  importRollback(batchId: string, body: { orgId: string }) {
    return this.request<{ removed: number }>({ method: 'POST', path: `/imports/${encodeURIComponent(batchId)}/rollback`, body });
  }

  // ── direct channel (W172, AH-C2.c): a provider's OWN site -> Clinic `/direct/v1`, signed with its own DIRECT_SITE credential, commission-free CLINIC_LINK source ──
  // Every call below needs the organisation's `clinic.direct_site_api_v1` flag ON and the clinic on this client's allowlist (403 FEATURE_DISABLED / DIRECT_SITE_CLINIC_NOT_ALLOWED).
  // Idempotency: holds and bookings take the caller's key; a retry after a timeout with the SAME key returns the committed result, the same key for another slot is 409 IDEMPOTENCY_KEY_REUSED.
  // Error codes: see `Docs/KIORLY_CONNECTOR.md` (Direct channel) and `DIRECT_ERROR_CODES` / `directErrorKind`.
  directSlots(clinicId: string, q: { clinicianId: string; typeId: string; from: string; to: string; serviceLocation?: string; district?: string; lat?: number; lng?: number }) {
    return this.request<{ slots: { startsAt: string; endsAt: string; roomLabel?: string | null }[]; channel: 'DIRECT'; [k: string]: unknown }>({ method: 'GET', path: `/clinics/${encodeURIComponent(clinicId)}/slots`, query: q, clinicId, direct: true });
  }
  directCreateHold(idempotencyKey: string, body: { clinicId: string; clinicianId: string; typeId: string; startsAt: string; endsAt?: string; market?: string; visitAddress?: VisitAddressPayload }) {
    return this.request<any>({ method: 'POST', path: '/holds', body, idempotencyKey, clinicId: body.clinicId, direct: true });
  }
  directReleaseHold(clinicId: string, holdId: string) {
    return this.request<any>({ method: 'DELETE', path: `/holds/${encodeURIComponent(holdId)}`, clinicId, direct: true });
  }
  /** `holdExternalRef` is the Idempotency-Key the hold was created with (the Clinic namespaces it per client). The source is always CLINIC_LINK; a `channel` in the body is ignored. */
  directConfirmBooking(idempotencyKey: string, body: Record<string, unknown> & { clinicId: string }) {
    return this.request<any>({ method: 'POST', path: '/bookings', body, idempotencyKey, clinicId: body.clinicId, direct: true });
  }
  directGetBooking(externalRef: string, clinicId?: string) {
    return this.request<any>({ method: 'GET', path: `/bookings/${encodeURIComponent(externalRef)}`, clinicId, direct: true });
  }
  /** Still open while the clinic is paused (a patient can always cancel); repeating it returns the same result. Clinic cancellation policy applies (422 CANCELLATION_WINDOW_CLOSED). */
  directCancelBooking(externalRef: string, reason: string | undefined, clinicId?: string) {
    return this.request<any>({ method: 'POST', path: `/bookings/${encodeURIComponent(externalRef)}/cancel`, body: { reason }, clinicId, direct: true });
  }
  /** 409 SLOT_TAKEN (with `alternatives`) when the target is not free; 503 CLINIC_PAUSED while paused; 422 RESCHEDULE_WINDOW_CLOSED / RESCHEDULE_LIMIT_REACHED by clinic policy. */
  directRescheduleBooking(externalRef: string, body: { startsAt: string; endsAt?: string; holdId?: string }, clinicId?: string) {
    return this.request<any>({ method: 'POST', path: `/bookings/${encodeURIComponent(externalRef)}/reschedule`, body, clinicId, direct: true });
  }
}
