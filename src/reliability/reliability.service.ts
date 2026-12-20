import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { cfg } from '../common/config';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { FlagsService } from '../control-plane/control-plane-public';
import { PatientService } from '../patient/patient-public';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { detectPhi } from '../safety/safety-public';
import { VISIT_OUTCOME_REGISTRAR, type VisitOutcomeRegistrarPort } from '../common/ports/visit-outcome.port';
import {
  CONDUCT_CATEGORIES, DEFAULT_RULES, DISPUTE_REASONS, EXCUSE_CODES, PURPOSE, type RuleConfig, type Urgency,
  depositRuleApplies, expiryOf, isLateCancel, ownsKey, providerKeyOf, summarise, validateRules,
} from './reliability-core';

export const FLAG = 'kiorly.patient_reliability';
export const BADGE_FLAG = 'kiorly.valued_patient_badge';
export const DEPOSIT_FLAG = 'kiorly.reliability_deposit_rule';
const MARKET = 'EG';
const NEGATIVE = ['NO_SHOW', 'LATE_CANCEL', 'PAYMENT_OVERDUE'];
const ACTIVE_BOOKING = ['HELD', 'PENDING_CLINIC', 'CONFIRMED', 'CHECKED_IN'];
const DAY = 24 * 3600_000;
export type Caller = { product: string; orgRef: string };
type Located = { sub: string; providerKey: string; providerType: string; sourceType: 'BOOKING' | 'VERTICAL_BOOKING'; sourceRef: string; active: boolean; startsAt: Date };

const careTypeToProvider = (careType: string) => (careType === 'PHYSIO' ? 'PHYSIO' : careType === 'NURSING' || careType === 'NURSE' ? 'NURSE' : 'CLINIC');
const clean = (s: unknown, max: number) => (typeof s === 'string' ? s.trim().slice(0, max) : '');

/**
 * Patient reliability record (founder 4 Dec 2026). PRIVATE and fact-based: no public rating, no provider opinion, no free text from providers, nothing clinical.
 * Facts come from the system (Kiorly bookings and the signed product outcome event) and expire with the rolling window. A provider sees a simple indicator only for
 * a patient booking or booked with it (every view audited); the patient sees and can dispute every entry; ops resolves disputes and conduct reports with a reason.
 * Use is protection only: an optional deposit for ROUTINE bookings above a threshold. It never blocks a booking and never touches urgent or emergency visits.
 */
@Injectable()
export class ReliabilityService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('Reliability');
  private timer?: NodeJS.Timeout;
  constructor(private readonly prisma: PrismaService, private readonly zoneReads: ZoneReads, private readonly flags: FlagsService, private readonly patients: PatientService, @Optional() @Inject(VISIT_OUTCOME_REGISTRAR) private readonly vertical?: VisitOutcomeRegistrarPort) {}

  onModuleInit() {
    this.vertical?.onVisitOutcome((e) => this.onVisitOutcome(e));
    this.patients.registerExport('reliability', async (sub) => ({
      facts: await this.prisma.reliabilityFact.findMany({ where: { sub }, select: { id: true, kind: true, providerType: true, occurredAt: true, status: true, purpose: true, expiresAt: true } }),
      disputes: await this.prisma.reliabilityDispute.findMany({ where: { sub }, select: { id: true, factId: true, reasonCode: true, status: true, createdAt: true, resolvedAt: true } }),
      sanctions: await this.prisma.accountSanction.findMany({ where: { sub }, select: { id: true, kind: true, status: true, reason: true, createdAt: true, endsAt: true } }),
    }));
    this.patients.registerAnonymizer('reliability', async (sub) => {
      const anon = `deleted:${createHash('sha256').update(sub).digest('hex').slice(0, 10)}`;
      await this.prisma.reliabilityFact.deleteMany({ where: { sub } }); // nothing to keep once the account is gone: the record exists only to protect future bookings
      await this.prisma.reliabilityDispute.updateMany({ where: { sub }, data: { sub: anon, note: null } });
      await this.prisma.reliabilityBadgeGrant.deleteMany({ where: { sub } });
      await this.prisma.patientReliabilityPrefs.deleteMany({ where: { sub } });
      await this.prisma.conductReport.updateMany({ where: { sub }, data: { sub: anon, note: null } });
      await this.prisma.accountSanction.updateMany({ where: { sub }, data: { sub: anon, appealNote: null } });
    });
    if (cfg().jobsEnabled) this.timer = setInterval(() => void this.purgeExpired().catch((e) => this.log.warn(`purge: ${(e as Error).message}`)), 6 * 3600_000);
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  // ── configuration ──────────────────────────────────────────────────────────────────────────────────────────────────────────
  async rules(market = MARKET): Promise<RuleConfig & { version: number; updatedAt: Date | null; updatedBy: string | null }> {
    const c = await this.prisma.reliabilityConfig.findUnique({ where: { market } });
    if (!c) return { ...DEFAULT_RULES, version: 0, updatedAt: null, updatedBy: null };
    return {
      windowBookings: c.windowBookings, windowMonths: c.windowMonths, newPatientMinBookings: c.newPatientMinBookings, lateCancelHours: { ...DEFAULT_RULES.lateCancelHours, ...(c.lateCancelHours as Record<string, number>) },
      depositNoShowThreshold: c.depositNoShowThreshold, depositAmountMinor: c.depositAmountMinor, badgeMinAttended: c.badgeMinAttended, shareAcrossProviders: c.shareAcrossProviders,
      wording: { ...DEFAULT_RULES.wording, ...(c.wording as object) } as RuleConfig['wording'], version: c.version, updatedAt: c.updatedAt, updatedBy: c.updatedBy,
    };
  }
  async updateRules(actor: string, patch: Partial<Omit<RuleConfig, 'wording'>> & { wording?: Record<string, { en: string; ar: string }>; reason?: string }, market = MARKET) {
    const reason = clean(patch.reason, 300);
    if (reason.length < 5) throw badRequest('REASON_REQUIRED', 'A reason (5 characters or more) is required for a configuration change');
    const { reason: _r, ...p } = patch;
    const allowed = ['windowBookings', 'windowMonths', 'newPatientMinBookings', 'lateCancelHours', 'depositNoShowThreshold', 'depositAmountMinor', 'badgeMinAttended', 'shareAcrossProviders', 'wording'];
    const unknown = Object.keys(p).filter((k) => !allowed.includes(k));
    if (unknown.length) throw badRequest('INVALID_CONFIG', `Unknown fields: ${unknown.join(', ')}`);
    if (p.shareAcrossProviders !== undefined && typeof p.shareAcrossProviders !== 'boolean') throw badRequest('INVALID_CONFIG', 'shareAcrossProviders must be true or false');
    const before = await this.rules(market);
    const next = { ...before, ...p, lateCancelHours: { ...before.lateCancelHours, ...(p.lateCancelHours ?? {}) }, wording: { ...before.wording, ...(p.wording ?? {}) } as RuleConfig['wording'] };
    const problems = validateRules({ ...p, ...(p.lateCancelHours ? { lateCancelHours: p.lateCancelHours } : {}), ...(p.wording ? { wording: next.wording } : {}) } as Partial<RuleConfig>);
    if (p.wording) for (const k of Object.keys(p.wording)) if (!(k in before.wording)) problems.push(`wording.${k} is not a wording key`);
    if (problems.length) throw badRequest('INVALID_CONFIG', problems.join('; '), { problems });
    const data = { windowBookings: next.windowBookings, windowMonths: next.windowMonths, newPatientMinBookings: next.newPatientMinBookings, lateCancelHours: next.lateCancelHours, depositNoShowThreshold: next.depositNoShowThreshold, depositAmountMinor: next.depositAmountMinor, badgeMinAttended: next.badgeMinAttended, shareAcrossProviders: next.shareAcrossProviders, wording: next.wording as object, updatedBy: actor };
    await this.prisma.reliabilityConfig.upsert({ where: { market }, create: { market, ...data }, update: { ...data, version: { increment: 1 } } });
    await this.audit(actor, 'reliability.config_update', 'ReliabilityConfig', market, { reason, changed: Object.keys(p) });
    return this.rules(market);
  }

  // ── facts ──────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  /** Derive this patient's facts from their Kiorly bookings (idempotent). Dependants' bookings are never counted against the account holder. */
  async sync(sub: string, rules?: RuleConfig) {
    const r = rules ?? (await this.rules());
    const since = new Date(Date.now() - r.windowMonths * 31 * DAY);
    const rows = await this.zoneReads.of('BookingIntent').findMany({ where: { sub, dependantId: null, startsAt: { gte: since }, status: { in: ['COMPLETED', 'NO_SHOW', 'CANCELLED'] } }, select: { id: true, tenantId: true, clinicId: true, careType: true, status: true, cancelledBy: true, startsAt: true, terminalAt: true, updatedAt: true, urgency: true, depositStatus: true } });
    const data: Array<{ id: string; sub: string; providerKey: string; providerType: string; sourceType: string; sourceRef: string; kind: string; occurredAt: Date; urgent: boolean; expiresAt: Date; purpose: string }> = [];
    for (const b of rows) {
      const providerType = careTypeToProvider(b.careType);
      const base = { sub, providerKey: providerKeyOf('CLINIC', null, b.tenantId ?? b.clinicId), providerType, sourceType: 'BOOKING', sourceRef: b.id, urgent: b.urgency === 'URGENT' || b.urgency === 'EMERGENCY', purpose: PURPOSE };
      let kind: string | null = null; let at = b.startsAt;
      if (b.status === 'COMPLETED') kind = 'ATTENDED';
      else if (b.status === 'NO_SHOW') kind = 'NO_SHOW';
      else if (b.status === 'CANCELLED' && b.cancelledBy === 'PATIENT') { at = b.terminalAt ?? b.updatedAt; if (isLateCancel(at, b.startsAt, r.lateCancelHours[providerType] ?? 24)) kind = 'LATE_CANCEL'; }
      if (kind) data.push({ id: newId('kx_rf'), ...base, kind, occurredAt: at, expiresAt: expiryOf(at, r.windowMonths) });
      if (['PAID', 'RELEASED', 'FORFEITED'].includes(b.depositStatus)) data.push({ id: newId('kx_rf'), ...base, kind: 'PAYMENT_SETTLED', occurredAt: b.startsAt, expiresAt: expiryOf(b.startsAt, r.windowMonths) });
    }
    if (data.length) await this.prisma.reliabilityFact.createMany({ data, skipDuplicates: true });
  }

  /** Signed product outcome event (VerticalVisitOutcome, contracts): only for a Kiorly booking AT THE SENDING PROVIDER; a provider can never write a fact elsewhere. */
  async onVisitOutcome(e: { product: string; registrationId: string | null; orgRef: string; data: Record<string, any> }): Promise<'APPLIED' | 'IGNORED'> {
    if (!(await this.flags.isEnabled(FLAG, { market: MARKET }))) return 'IGNORED';
    const ref = typeof e.data.bookingRef === 'string' ? e.data.bookingRef : typeof e.data.holdId === 'string' ? e.data.holdId : null;
    if (!ref || ref.length > 128) return 'IGNORED';
    const vb = await this.zoneReads.of('VerticalBooking').findFirst({ where: { product: e.product, registrationId: e.registrationId, orgRef: e.orgRef, OR: [{ bookingRef: ref }, { holdId: ref }, { id: ref }] } });
    if (!vb || vb.dependantId) return 'IGNORED';
    const r = await this.rules();
    const at = typeof e.data.occurredAt === 'string' && !Number.isNaN(Date.parse(e.data.occurredAt)) ? new Date(e.data.occurredAt) : new Date();
    const outcome = ({ ATTENDED: 'ATTENDED', NO_SHOW: 'NO_SHOW', LATE_CANCELLED: 'LATE_CANCEL' } as Record<string, string>)[String(e.data.outcome)];
    const payment = ({ SETTLED: 'PAYMENT_SETTLED', OVERDUE: 'PAYMENT_OVERDUE' } as Record<string, string>)[String(e.data.payment ?? '')];
    if (!outcome && !payment) return 'IGNORED';
    const base = { sub: vb.sub, providerKey: providerKeyOf(vb.product, vb.registrationId, vb.orgRef), providerType: vb.product, sourceType: 'VERTICAL_BOOKING', sourceRef: vb.id, urgent: e.data.urgent === true, occurredAt: at, expiresAt: expiryOf(at, r.windowMonths), purpose: PURPOSE };
    const rows = [outcome, payment].filter(Boolean).map((kind) => ({ id: newId('kx_rf'), ...base, kind: kind! }));
    // a settled payment supersedes an earlier overdue one for the same booking
    if (payment === 'PAYMENT_SETTLED') await this.prisma.reliabilityFact.updateMany({ where: { sourceType: 'VERTICAL_BOOKING', sourceRef: vb.id, kind: 'PAYMENT_OVERDUE', status: 'ACTIVE' }, data: { status: 'REMOVED' } });
    const n = await this.prisma.reliabilityFact.createMany({ data: rows, skipDuplicates: true });
    return n.count ? 'APPLIED' : 'IGNORED';
  }

  async purgeExpired(now = new Date()) {
    const r = await this.prisma.reliabilityFact.deleteMany({ where: { expiresAt: { lte: now }, status: { not: 'DISPUTED' } } });
    return { purged: r.count };
  }

  private async factsFor(sub: string, onlyKeys?: (key: string) => boolean) {
    const now = new Date();
    await this.prisma.reliabilityFact.deleteMany({ where: { sub, expiresAt: { lte: now }, status: { not: 'DISPUTED' } } }); // expiry is enforced at read too, not only by the job
    const all = await this.prisma.reliabilityFact.findMany({ where: { sub }, orderBy: { occurredAt: 'desc' } });
    return onlyKeys ? all.filter((f) => onlyKeys(f.providerKey)) : all;
  }

  // ── provider (signed product read) ─────────────────────────────────────────────────────────────────────────────────────────
  /** A booking at the caller's organisation, found by any of its references. Another organisation's booking is "not found" (the caller learns nothing). */
  private async locate(caller: Caller, bookingRef: unknown): Promise<Located> {
    if (typeof bookingRef !== 'string' || !bookingRef || bookingRef.length > 128) throw badRequest('INVALID_REQUEST', 'bookingRef is required');
    const now = Date.now();
    const bi = await this.zoneReads.of('BookingIntent').findMany({ where: { OR: [{ id: bookingRef }, { kiorlyAppointmentId: bookingRef }] }, take: 5 });
    for (const b of bi) {
      const key = providerKeyOf('CLINIC', null, b.tenantId ?? b.clinicId);
      if (b.dependantId || !ownsKey(caller, key)) continue;
      return { sub: b.sub, providerKey: key, providerType: careTypeToProvider(b.careType), sourceType: 'BOOKING', sourceRef: b.id, startsAt: b.startsAt, active: ACTIVE_BOOKING.includes(b.status) && b.startsAt.getTime() > now - DAY };
    }
    const vb = await this.zoneReads.of('VerticalBooking').findMany({ where: { OR: [{ id: bookingRef }, { holdId: bookingRef }, { bookingRef }] }, take: 5 });
    for (const b of vb) {
      const key = providerKeyOf(b.product, b.registrationId, b.orgRef);
      if (b.dependantId || !ownsKey(caller, key)) continue;
      return { sub: b.sub, providerKey: key, providerType: b.product, sourceType: 'VERTICAL_BOOKING', sourceRef: b.id, startsAt: b.startsAt, active: ['HELD', 'CONFIRMED'].includes(b.status) && b.startsAt.getTime() > now - DAY };
    }
    throw notFound('BOOKING_NOT_FOUND', 'No booking with this reference at your organisation');
  }

  /** The indicator a provider sees for a patient who is booking or booked with it. Every view is audited. Never anything clinical, never which other provider. */
  async indicator(caller: Caller, bookingRef: unknown) {
    await this.flags.assertEnabled(FLAG, { market: MARKET });
    const at = await this.locate(caller, bookingRef);
    if (!at.active) throw forbidden('NOT_AN_ACTIVE_BOOKING', 'The indicator is only available while the patient is booking or booked with you');
    const r = await this.rules();
    await this.sync(at.sub, r);
    const facts = await this.factsFor(at.sub, r.shareAcrossProviders ? undefined : (k) => ownsKey(caller, k));
    const s = summarise(facts, r);
    const badge = await this.badgeFor(at.sub, s.badgeEarned, at.providerKey);
    const depositOn = await this.flags.isEnabled(DEPOSIT_FLAG, { market: MARKET });
    await this.audit(`${caller.product}:${caller.orgRef}`, 'reliability.view', 'PatientReliability', at.sub, { bookingRef: String(bookingRef).slice(0, 128), indicator: s.indicator, purpose: PURPOSE });
    return {
      bookingRef, indicator: s.indicator, label: s.label,
      facts: { bookingsConsidered: s.bookingsConsidered, attended: s.attended, noShows: s.noShows, lateCancellations: s.lateCancels, overduePayments: s.overduePayments },
      valuedPatient: badge.visible ? { label: r.wording.VALUED } : null,
      depositAdvised: depositOn && s.depositAdvised,
      window: { bookings: r.windowBookings, months: r.windowMonths },
      checkedAt: new Date().toISOString(),
    };
  }

  /** A provider marks a no-show or late cancellation at ITS OWN organisation as excused (the patient was ill, or the provider was at fault). */
  async excuse(caller: Caller, b: { bookingRef?: unknown; excuseCode?: unknown }) {
    await this.flags.assertEnabled(FLAG, { market: MARKET });
    if (!(EXCUSE_CODES as readonly string[]).includes(String(b.excuseCode))) throw badRequest('INVALID_EXCUSE', `excuseCode must be one of ${EXCUSE_CODES.join(', ')}`);
    const at = await this.locate(caller, b.bookingRef);
    await this.sync(at.sub);
    const r = await this.prisma.reliabilityFact.updateMany({ where: { sourceType: at.sourceType, sourceRef: at.sourceRef, providerKey: at.providerKey, kind: { in: ['NO_SHOW', 'LATE_CANCEL'] }, status: { in: ['ACTIVE', 'DISPUTED'] } }, data: { status: 'EXCUSED', excuseCode: String(b.excuseCode), excusedBy: `${caller.product}:${caller.orgRef}`, excusedAt: new Date() } });
    if (!r.count) throw conflict('NOTHING_TO_EXCUSE', 'There is no no-show or late cancellation on this booking');
    await this.prisma.reliabilityDispute.updateMany({ where: { sub: at.sub, status: 'OPEN', factId: { in: (await this.prisma.reliabilityFact.findMany({ where: { sourceRef: at.sourceRef, status: 'EXCUSED' }, select: { id: true } })).map((f) => f.id) } }, data: { status: 'UPHELD', resolutionReason: 'Excused by the provider', resolvedBy: `${caller.product}:${caller.orgRef}`, resolvedAt: new Date() } });
    await this.audit(`${caller.product}:${caller.orgRef}`, 'reliability.excuse', 'ReliabilityFact', at.sub, { bookingRef: at.sourceRef, excuseCode: b.excuseCode, count: r.count });
    return { bookingRef: b.bookingRef, excused: r.count };
  }

  /** "Valued patient": a provider may grant it to a patient who attended there; positive only, shown only with the patient's consent. */
  async grantBadge(caller: Caller, b: { bookingRef?: unknown }) {
    await this.flags.assertEnabled(BADGE_FLAG, { market: MARKET });
    const at = await this.locate(caller, b.bookingRef);
    await this.sync(at.sub);
    const attended = await this.prisma.reliabilityFact.count({ where: { sub: at.sub, providerKey: at.providerKey, kind: 'ATTENDED', status: 'ACTIVE' } });
    if (!attended) throw conflict('NO_ATTENDED_VISIT', 'A provider can recognise a patient only after an attended visit');
    const r = await this.rules();
    const expiresAt = expiryOf(new Date(), r.windowMonths);
    await this.prisma.reliabilityBadgeGrant.upsert({ where: { sub_providerKey: { sub: at.sub, providerKey: at.providerKey } }, create: { id: newId('kx_rb'), sub: at.sub, providerKey: at.providerKey, grantedBy: `${caller.product}:${caller.orgRef}`, expiresAt }, update: { expiresAt } });
    await this.audit(`${caller.product}:${caller.orgRef}`, 'reliability.badge_grant', 'PatientReliability', at.sub, { bookingRef: at.sourceRef });
    return { bookingRef: b.bookingRef, granted: true, expiresAt: expiresAt.toISOString() };
  }

  /** A private report of harassment or abuse to Kiorly Trust & Safety. Never shown on any profile, never in the indicator. */
  async conductReport(caller: Caller, b: { bookingRef?: unknown; category?: unknown; note?: unknown }) {
    await this.flags.assertEnabled(FLAG, { market: MARKET });
    if (!(CONDUCT_CATEGORIES as readonly string[]).includes(String(b.category))) throw badRequest('INVALID_CATEGORY', `category must be one of ${CONDUCT_CATEGORIES.join(', ')}`);
    const note = clean(b.note, 500) || null;
    if (note && detectPhi(note).length) throw badRequest('NOTE_LOOKS_SENSITIVE', 'Describe the behaviour only; no health, identity or contact details');
    const at = await this.locate(caller, b.bookingRef);
    const rep = await this.prisma.conductReport.create({ data: { id: newId('kx_cr'), sub: at.sub, providerKey: at.providerKey, bookingRef: at.sourceRef, category: String(b.category), note } });
    await this.audit(`${caller.product}:${caller.orgRef}`, 'reliability.conduct_report', 'ConductReport', rep.id, { category: rep.category });
    return { reportId: rep.id, status: rep.status };
  }

  private async badgeFor(sub: string, earned: boolean, providerKey?: string) {
    if (!(await this.flags.isEnabled(BADGE_FLAG, { market: MARKET }))) return { available: false, earned: false, granted: false, consent: false, visible: false };
    const consent = (await this.prisma.patientReliabilityPrefs.findUnique({ where: { sub } }))?.badgeConsent ?? false;
    const grants = await this.prisma.reliabilityBadgeGrant.findMany({ where: { sub, expiresAt: { gt: new Date() } } });
    const granted = grants.length > 0; // a recognition from any provider counts; providerKey is kept for the audit trail only
    void providerKey;
    return { available: true, earned, granted, consent, visible: consent && (earned || granted) };
  }

  // ── patient ────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  async mine(sub: string) {
    await this.flags.assertEnabled(FLAG, { market: MARKET });
    const r = await this.rules();
    await this.sync(sub, r);
    const facts = await this.factsFor(sub);
    const s = summarise(facts, r);
    const disputes = await this.prisma.reliabilityDispute.findMany({ where: { sub }, orderBy: { createdAt: 'desc' } });
    const names = await this.providerNames(facts);
    const sanctions = await this.prisma.accountSanction.findMany({ where: { sub }, orderBy: { createdAt: 'desc' } });
    return {
      summary: { indicator: s.indicator, label: s.label, bookingsConsidered: s.bookingsConsidered, attended: s.attended, noShows: s.noShows, lateCancellations: s.lateCancels, overduePayments: s.overduePayments, settledPayments: s.settledPayments },
      window: { bookings: r.windowBookings, months: r.windowMonths },
      depositMayApply: s.depositAdvised && (await this.flags.isEnabled(DEPOSIT_FLAG, { market: MARKET })),
      badge: { ...(await this.badgeFor(sub, s.badgeEarned)), minAttended: r.badgeMinAttended },
      badgeLabel: r.wording.VALUED,
      entries: facts.map((f) => {
        const d = disputes.find((x) => x.factId === f.id);
        return { id: f.id, kind: f.kind, providerType: f.providerType, providerName: names.get(f.sourceRef) ?? null, occurredAt: f.occurredAt, expiresAt: f.expiresAt, status: f.status, urgent: f.urgent, excuseCode: f.excuseCode, disputable: NEGATIVE.includes(f.kind) && f.status === 'ACTIVE' && !d, dispute: d ? { id: d.id, status: d.status, reasonCode: d.reasonCode, resolutionReason: d.resolutionReason, createdAt: d.createdAt, resolvedAt: d.resolvedAt } : null };
      }),
      sanctions: sanctions.map((x) => ({ id: x.id, kind: x.kind, status: x.status, reason: x.reason, createdAt: x.createdAt, endsAt: x.endsAt, appealable: x.status === 'ACTIVE', appealDecision: x.appealDecision, appealReason: x.appealReason })),
      purpose: PURPOSE,
    };
  }
  /** Names of the patient's OWN providers for their own view (never shown to anyone else). */
  private async providerNames(facts: Array<{ sourceType: string; sourceRef: string }>) {
    const m = new Map<string, string>();
    const bIds = facts.filter((f) => f.sourceType === 'BOOKING').map((f) => f.sourceRef);
    const vIds = facts.filter((f) => f.sourceType === 'VERTICAL_BOOKING').map((f) => f.sourceRef);
    if (bIds.length) {
      const bs = await this.zoneReads.of('BookingIntent').findMany({ where: { id: { in: bIds } }, select: { id: true, providerId: true } });
      const ps = await this.zoneReads.of('Provider').findMany({ where: { id: { in: bs.map((b) => b.providerId) } }, select: { id: true, nameEn: true } });
      for (const b of bs) { const p = ps.find((x) => x.id === b.providerId); if (p?.nameEn) m.set(b.id, p.nameEn); }
    }
    if (vIds.length) for (const v of await this.zoneReads.of('VerticalBooking').findMany({ where: { id: { in: vIds } }, select: { id: true, providerName: true } })) m.set(v.id, v.providerName);
    return m;
  }

  async dispute(sub: string, factId: string, b: { reasonCode?: unknown; note?: unknown }) {
    await this.flags.assertEnabled(FLAG, { market: MARKET });
    if (!(DISPUTE_REASONS as readonly string[]).includes(String(b.reasonCode))) throw badRequest('INVALID_REASON', `reasonCode must be one of ${DISPUTE_REASONS.join(', ')}`);
    const note = clean(b.note, 300) || null;
    if (note && detectPhi(note).length) throw badRequest('NOTE_LOOKS_SENSITIVE', 'Please leave out health, identity and contact details');
    const f = await this.prisma.reliabilityFact.findUnique({ where: { id: factId } });
    if (!f || f.sub !== sub) throw notFound('ENTRY_NOT_FOUND', 'Entry not found');
    if (!NEGATIVE.includes(f.kind)) throw badRequest('NOT_DISPUTABLE', 'Only a no-show, a late cancellation or an overdue payment can be disputed');
    if (f.status !== 'ACTIVE') throw conflict('ALREADY_HANDLED', 'This entry is already under review, excused or removed');
    const d = await this.prisma.$transaction(async (tx) => {
      const moved = await tx.reliabilityFact.updateMany({ where: { id: f.id, status: 'ACTIVE' }, data: { status: 'DISPUTED' } });
      if (!moved.count) throw conflict('ALREADY_HANDLED', 'This entry is already under review');
      return tx.reliabilityDispute.create({ data: { id: newId('kx_rd'), factId: f.id, sub, reasonCode: String(b.reasonCode), note } });
    });
    await this.audit(sub, 'reliability.dispute_open', 'ReliabilityDispute', d.id, { factId: f.id, reasonCode: d.reasonCode });
    return { id: d.id, status: d.status, factStatus: 'DISPUTED' };
  }

  async setBadgeConsent(sub: string, visible: unknown) {
    await this.flags.assertEnabled(BADGE_FLAG, { market: MARKET });
    if (typeof visible !== 'boolean') throw badRequest('INVALID_REQUEST', 'visible must be true or false');
    await this.prisma.patientReliabilityPrefs.upsert({ where: { sub }, create: { sub, badgeConsent: visible }, update: { badgeConsent: visible } });
    await this.audit(sub, visible ? 'reliability.badge_shown' : 'reliability.badge_hidden', 'PatientReliabilityPrefs', sub, {});
    return { visible };
  }

  async appeal(sub: string, sanctionId: string, note: unknown) {
    const n = clean(note, 1000);
    if (n.length < 10) throw badRequest('APPEAL_TOO_SHORT', 'Tell us briefly why (10 characters or more)');
    if (detectPhi(n).length) throw badRequest('NOTE_LOOKS_SENSITIVE', 'Please leave out health, identity and contact details');
    const s = await this.prisma.accountSanction.findUnique({ where: { id: sanctionId } });
    if (!s || s.sub !== sub) throw notFound('SANCTION_NOT_FOUND', 'Not found');
    const r = await this.prisma.accountSanction.updateMany({ where: { id: s.id, status: 'ACTIVE' }, data: { status: 'APPEALED', appealNote: n, appealedAt: new Date() } });
    if (!r.count) throw conflict('NOT_APPEALABLE', 'This decision has already been appealed or closed');
    await this.audit(sub, 'reliability.sanction_appeal', 'AccountSanction', s.id, {});
    return { id: s.id, status: 'APPEALED' };
  }

  // ── booking hooks (protection, never exclusion) ─────────────────────────────────────────────────────────────────────────────
  /**
   * Called by booking creation. Returns a deposit requirement for a ROUTINE booking when the patient's no-shows reached the threshold, else null.
   * NEVER throws (a failure means "no deposit"), never blocks, never applies to URGENT or EMERGENCY visits.
   */
  async depositAdvice(sub: string, urgency: Urgency | null | undefined): Promise<{ amountMinor: number; noShows: number } | null> {
    try {
      if ((urgency ?? 'ROUTINE') !== 'ROUTINE') return null;
      if (!(await this.flags.isEnabled(FLAG, { market: MARKET })) || !(await this.flags.isEnabled(DEPOSIT_FLAG, { market: MARKET }))) return null;
      const r = await this.rules();
      await this.sync(sub, r);
      const s = summarise(await this.factsFor(sub), r);
      return depositRuleApplies(s, urgency) ? { amountMinor: r.depositAmountMinor, noShows: s.noShows } : null;
    } catch (e) {
      this.log.warn(`deposit advice for a booking failed (no deposit asked): ${(e as Error).message}`);
      return null;
    }
  }

  /** An ops suspension (conduct, with reason and appeal) stops ROUTINE marketplace bookings only; urgent and emergency bookings always go through. */
  async assertMayBook(sub: string, urgency: Urgency | null | undefined) {
    if ((urgency ?? 'ROUTINE') !== 'ROUTINE') return;
    if (!(await this.flags.isEnabled(FLAG, { market: MARKET }).catch(() => false))) return;
    const now = new Date();
    const s = await this.prisma.accountSanction.findFirst({ where: { sub, kind: 'SUSPENSION', status: { in: ['ACTIVE', 'APPEALED', 'UPHELD'] }, OR: [{ endsAt: null }, { endsAt: { gt: now } }] } });
    if (s) throw forbidden('ACCOUNT_SUSPENDED', 'Your account is suspended for routine bookings. You can appeal from your account; urgent and emergency bookings are not affected.', { sanctionId: s.id, endsAt: s.endsAt });
  }

  // ── ops ────────────────────────────────────────────────────────────────────────────────────────────────────────────────────
  async disputes(status = 'OPEN') {
    const ds = await this.prisma.reliabilityDispute.findMany({ where: { status }, orderBy: { createdAt: 'asc' }, take: 200 });
    const facts = await this.prisma.reliabilityFact.findMany({ where: { id: { in: ds.map((d) => d.factId) } } });
    return ds.map((d) => { const f = facts.find((x) => x.id === d.factId); return { id: d.id, sub: d.sub, reasonCode: d.reasonCode, note: d.note, status: d.status, createdAt: d.createdAt, resolutionReason: d.resolutionReason, fact: f ? { id: f.id, kind: f.kind, providerType: f.providerType, providerKey: f.providerKey, occurredAt: f.occurredAt, sourceType: f.sourceType, sourceRef: f.sourceRef } : null }; });
  }
  async resolveDispute(actor: string, id: string, b: { decision?: unknown; reason?: unknown }) {
    const reason = clean(b.reason, 500);
    if (b.decision !== 'UPHOLD' && b.decision !== 'REJECT') throw badRequest('INVALID_DECISION', 'decision must be UPHOLD (remove the entry) or REJECT (keep it)');
    if (reason.length < 5) throw badRequest('REASON_REQUIRED', 'A reason is required');
    const d = await this.prisma.reliabilityDispute.findUnique({ where: { id } });
    if (!d) throw notFound('DISPUTE_NOT_FOUND', 'Dispute not found');
    if (d.status !== 'OPEN') throw conflict('DISPUTE_CLOSED', 'This dispute is already resolved');
    const upheld = b.decision === 'UPHOLD';
    await this.prisma.$transaction(async (tx) => {
      const r = await tx.reliabilityDispute.updateMany({ where: { id, status: 'OPEN' }, data: { status: upheld ? 'UPHELD' : 'REJECTED', resolutionReason: reason, resolvedBy: actor, resolvedAt: new Date() } });
      if (!r.count) throw conflict('DISPUTE_CLOSED', 'This dispute is already resolved');
      await tx.reliabilityFact.updateMany({ where: { id: d.factId, status: 'DISPUTED' }, data: { status: upheld ? 'REMOVED' : 'ACTIVE' } });
    });
    await this.audit(actor, 'reliability.dispute_resolve', 'ReliabilityDispute', id, { decision: b.decision, reason, factId: d.factId });
    return { id, status: upheld ? 'UPHELD' : 'REJECTED' };
  }
  /** Ops look-up of one patient's record (audited, for a dispute or a support case). */
  async opsRecord(actor: string, sub: string, reason: unknown) {
    const why = clean(reason, 200);
    if (why.length < 5) throw badRequest('REASON_REQUIRED', 'Say why you are opening this record');
    const r = await this.rules();
    await this.sync(sub, r);
    const facts = await this.factsFor(sub);
    const s = summarise(facts, r);
    await this.audit(actor, 'reliability.ops_view', 'PatientReliability', sub, { reason: why });
    return { sub, summary: s, entries: facts.map((f) => ({ id: f.id, kind: f.kind, providerType: f.providerType, providerKey: f.providerKey, occurredAt: f.occurredAt, status: f.status, urgent: f.urgent, excuseCode: f.excuseCode, expiresAt: f.expiresAt })), sanctions: await this.prisma.accountSanction.findMany({ where: { sub }, orderBy: { createdAt: 'desc' } }) };
  }
  conduct(status = 'OPEN') { return this.prisma.conductReport.findMany({ where: { status }, orderBy: { createdAt: 'asc' }, take: 200 }); }
  async actOnConduct(actor: string, id: string, b: { action?: unknown; reason?: unknown; days?: unknown }) {
    const reason = clean(b.reason, 500);
    if (!['WARN', 'SUSPEND', 'DISMISS'].includes(String(b.action))) throw badRequest('INVALID_ACTION', 'action must be WARN, SUSPEND or DISMISS');
    if (reason.length < 5) throw badRequest('REASON_REQUIRED', 'A reason is required');
    const days = b.days === undefined || b.days === null ? null : Number(b.days);
    if (days !== null && (!Number.isInteger(days) || days < 1 || days > 365)) throw badRequest('INVALID_DAYS', 'days must be 1..365');
    const rep = await this.prisma.conductReport.findUnique({ where: { id } });
    if (!rep) throw notFound('REPORT_NOT_FOUND', 'Report not found');
    if (rep.status !== 'OPEN') throw conflict('REPORT_CLOSED', 'This report is already decided');
    const outcome = b.action === 'WARN' ? 'WARNED' : b.action === 'SUSPEND' ? 'SUSPENDED' : 'NO_ACTION';
    const sanction = await this.prisma.$transaction(async (tx) => {
      const r = await tx.conductReport.updateMany({ where: { id, status: 'OPEN' }, data: { status: outcome === 'NO_ACTION' ? 'DISMISSED' : 'ACTIONED', outcome, decidedBy: actor, reason, decidedAt: new Date() } });
      if (!r.count) throw conflict('REPORT_CLOSED', 'This report is already decided');
      if (outcome === 'NO_ACTION') return null;
      return tx.accountSanction.create({ data: { id: newId('kx_sx'), sub: rep.sub, kind: outcome === 'WARNED' ? 'WARNING' : 'SUSPENSION', reason, reportId: id, createdBy: actor, endsAt: outcome === 'SUSPENDED' && days ? new Date(Date.now() + days * DAY) : null } });
    });
    await this.audit(actor, 'reliability.conduct_decision', 'ConductReport', id, { outcome, reason, sanctionId: sanction?.id ?? null, days });
    return { id, outcome, sanctionId: sanction?.id ?? null };
  }
  sanctions(status = 'APPEALED') { return this.prisma.accountSanction.findMany({ where: { status }, orderBy: { createdAt: 'asc' }, take: 200 }); }
  async decideAppeal(actor: string, id: string, b: { decision?: unknown; reason?: unknown }) {
    const reason = clean(b.reason, 500);
    if (b.decision !== 'LIFT' && b.decision !== 'UPHOLD') throw badRequest('INVALID_DECISION', 'decision must be LIFT or UPHOLD');
    if (reason.length < 5) throw badRequest('REASON_REQUIRED', 'A reason is required');
    const status = b.decision === 'LIFT' ? 'LIFTED' : 'UPHELD';
    const r = await this.prisma.accountSanction.updateMany({ where: { id, status: 'APPEALED' }, data: { status, appealDecision: status, appealReason: reason, decidedBy: actor, decidedAt: new Date() } });
    if (!r.count) throw conflict('NOT_APPEALED', 'Only an appealed decision can be decided');
    await this.audit(actor, 'reliability.appeal_decision', 'AccountSanction', id, { decision: b.decision, reason });
    return { id, status };
  }
  /** Ops lift of an ACTIVE or APPEALED sanction outside the appeal path (Control Center governed restore; the approval happened upstream). */
  async liftSanction(actor: string, id: string, reason: unknown) {
    const why = clean(reason, 500);
    if (why.length < 5) throw badRequest('REASON_REQUIRED', 'A reason is required');
    const r = await this.prisma.accountSanction.updateMany({ where: { id, status: { in: ['ACTIVE', 'APPEALED'] } }, data: { status: 'LIFTED', decidedBy: actor, decidedAt: new Date(), appealReason: why } });
    if (!r.count) throw conflict('SANCTION_NOT_ACTIVE', 'Only an active or appealed sanction can be lifted');
    await this.audit(actor, 'reliability.sanction_lifted', 'AccountSanction', id, { reason: why });
    return { id, status: 'LIFTED' };
  }
  /** What a provider would see for this patient (wording preview for ops). Audited like any view. */
  async preview(actor: string, sub: string) {
    const r = await this.rules();
    await this.sync(sub, r);
    const s = summarise(await this.factsFor(sub), r);
    await this.audit(actor, 'reliability.ops_preview', 'PatientReliability', sub, {});
    return { indicator: s.indicator, label: s.label, valuedPatient: s.badgeEarned ? r.wording.VALUED : null, depositAdvised: s.depositAdvised, facts: { bookingsConsidered: s.bookingsConsidered, noShows: s.noShows, lateCancellations: s.lateCancels, overduePayments: s.overduePayments } };
  }
  audits(take = 100) { return this.prisma.auditLog.findMany({ where: { action: { startsWith: 'reliability.' } }, orderBy: { createdAt: 'desc' }, take: Math.min(500, Math.max(1, take)) }); }

  private audit(actor: string, action: string, resource: string, resourceId: string, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({ data: { actor, action, resource, resourceId, metadata: metadata as object } });
  }
}
