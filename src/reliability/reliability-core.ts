/**
 * Patient reliability record: pure rules (no I/O). Founder decision 4 Dec 2026: providers never rate patients publicly; Kiorly keeps a PRIVATE, fact-based record
 * (attended visits, no-shows, late cancellations, settled and overdue payments) over a rolling window, shows a simple indicator only to a provider the patient is
 * booking or booked with, lets the patient see and dispute every entry, and uses it for protection (an optional deposit), never exclusion.
 */

export const FACT_KINDS = ['ATTENDED', 'NO_SHOW', 'LATE_CANCEL', 'PAYMENT_SETTLED', 'PAYMENT_OVERDUE'] as const;
export type FactKind = (typeof FACT_KINDS)[number];
export const PROVIDER_TYPES = ['CLINIC', 'NURSE', 'PHYSIO', 'DENTAL', 'RADIOLOGY', 'PHARMACY', 'LAB'] as const;
export type ProviderType = (typeof PROVIDER_TYPES)[number];
export const EXCUSE_CODES = ['PATIENT_ILLNESS', 'PROVIDER_FAULT', 'OTHER_AGREED'] as const;
export const DISPUTE_REASONS = ['DID_ATTEND', 'PROVIDER_CANCELLED', 'WRONG_PERSON', 'EMERGENCY', 'PAID_ALREADY', 'OTHER'] as const;
export const CONDUCT_CATEGORIES = ['HARASSMENT', 'VERBAL_ABUSE', 'THREAT', 'VIOLENCE', 'DISCRIMINATION', 'OTHER'] as const;
export const URGENCIES = ['ROUTINE', 'URGENT', 'EMERGENCY'] as const;
export type Urgency = (typeof URGENCIES)[number];
/** Recorded on every fact and in the data-protection note: the only purpose this record may be used for. */
export const PURPOSE = 'BOOKING_PROTECTION';

export type Wording = Record<'RELIABLE' | 'NEW' | 'NOTE_NO_SHOWS' | 'NOTE_LATE_CANCELS' | 'NOTE_OVERDUE' | 'VALUED', { en: string; ar: string }>;
export interface RuleConfig {
  windowBookings: number;
  windowMonths: number;
  newPatientMinBookings: number;
  lateCancelHours: Record<string, number>;
  depositNoShowThreshold: number;
  depositAmountMinor: number;
  badgeMinAttended: number;
  shareAcrossProviders: boolean;
  wording: Wording;
}

/** PROPOSED_DEFAULT (NEEDS_HUMAN: founder / ops confirm the numbers; counsel confirms the wording). */
export const DEFAULT_WORDING: Wording = {
  RELIABLE: { en: 'Reliable', ar: 'ملتزم بالمواعيد' },
  NEW: { en: 'New', ar: 'جديد' },
  NOTE_NO_SHOWS: { en: '{n} {n:no-show|no-shows} in the last {total} bookings', ar: 'عدم حضور: {n} من آخر {total} حجوزات' },
  NOTE_LATE_CANCELS: { en: '{n} late {n:cancellation|cancellations} in the last {total} bookings', ar: 'إلغاء متأخر: {n} من آخر {total} حجوزات' },
  NOTE_OVERDUE: { en: '{n} overdue {n:payment|payments}', ar: 'مدفوعات متأخرة: {n}' },
  VALUED: { en: 'Valued patient', ar: 'مريض مميز' },
};
export const DEFAULT_RULES: RuleConfig = {
  windowBookings: 10,
  windowMonths: 12,
  newPatientMinBookings: 3,
  lateCancelHours: { CLINIC: 24, NURSE: 12, PHYSIO: 24, DENTAL: 24, RADIOLOGY: 12, PHARMACY: 2, LAB: 12 },
  depositNoShowThreshold: 2,
  depositAmountMinor: 0,
  badgeMinAttended: 5,
  shareAcrossProviders: true,
  wording: DEFAULT_WORDING,
};
export const LIMITS = { windowBookings: [3, 50], windowMonths: [1, 24], newPatientMinBookings: [1, 10], depositNoShowThreshold: [1, 20], badgeMinAttended: [1, 50], lateCancelHours: [0, 168], depositAmountMinor: [0, 1_000_000] } as const;

export interface FactLike { id?: string; kind: string; occurredAt: Date; status: string; urgent: boolean; expiresAt: Date; providerKey: string }

/** A fact counts only while ACTIVE (not disputed, excused or removed), not expired and not from an urgent or emergency visit. */
export function counts(f: FactLike, now: Date): boolean {
  return f.status === 'ACTIVE' && f.expiresAt.getTime() > now.getTime() && !f.urgent;
}

export interface Summary {
  indicator: 'RELIABLE' | 'NEW' | 'NOTE';
  bookingsConsidered: number;
  attended: number;
  noShows: number;
  lateCancels: number;
  overduePayments: number;
  settledPayments: number;
  badgeEarned: boolean;
  depositAdvised: boolean;
  label: { en: string; ar: string };
}

/** `{n}` is the number; `{n:one|many}` picks the singular when n is 1. */
export const fill = (t: string, v: Record<string, number>) => t.replace(/\{(\w+)(?::([^|}]*)\|([^}]*))?\}/g, (_, k: string, one?: string, many?: string) => (one !== undefined ? (v[k] === 1 ? one : many!) : String(v[k] ?? '')));

/**
 * The indicator: the last `windowBookings` booking outcomes inside `windowMonths`. "New" until the patient has `newPatientMinBookings` outcomes and nothing
 * negative; "Reliable" when nothing negative; otherwise factual text ("2 no-shows in the last 6 bookings"). Payments are counted inside the month window only.
 */
export function summarise(facts: FactLike[], rules: RuleConfig, now = new Date()): Summary {
  const cutoff = new Date(now.getTime()); cutoff.setUTCMonth(cutoff.getUTCMonth() - rules.windowMonths);
  const live = facts.filter((f) => counts(f, now) && f.occurredAt.getTime() >= cutoff.getTime()); // a shorter window set by ops applies at once
  const outcomes = live.filter((f) => f.kind === 'ATTENDED' || f.kind === 'NO_SHOW' || f.kind === 'LATE_CANCEL').sort((a, b) => b.occurredAt.getTime() - a.occurredAt.getTime()).slice(0, rules.windowBookings);
  const n = (k: string, xs: FactLike[] = outcomes) => xs.filter((f) => f.kind === k).length;
  const attended = n('ATTENDED'); const noShows = n('NO_SHOW'); const lateCancels = n('LATE_CANCEL');
  const overduePayments = n('PAYMENT_OVERDUE', live); const settledPayments = n('PAYMENT_SETTLED', live);
  const total = outcomes.length;
  const negative = noShows + lateCancels + overduePayments > 0;
  const indicator: Summary['indicator'] = negative ? 'NOTE' : total < rules.newPatientMinBookings ? 'NEW' : 'RELIABLE';
  const w = rules.wording;
  let label: { en: string; ar: string };
  if (indicator !== 'NOTE') label = w[indicator];
  else {
    const parts: Array<{ en: string; ar: string }> = [];
    if (noShows) parts.push({ en: fill(w.NOTE_NO_SHOWS.en, { n: noShows, total }), ar: fill(w.NOTE_NO_SHOWS.ar, { n: noShows, total }) });
    if (lateCancels) parts.push({ en: fill(w.NOTE_LATE_CANCELS.en, { n: lateCancels, total }), ar: fill(w.NOTE_LATE_CANCELS.ar, { n: lateCancels, total }) });
    if (overduePayments) parts.push({ en: fill(w.NOTE_OVERDUE.en, { n: overduePayments }), ar: fill(w.NOTE_OVERDUE.ar, { n: overduePayments }) });
    label = { en: parts.map((p) => p.en).join(' · '), ar: parts.map((p) => p.ar).join(' · ') };
  }
  return {
    indicator, bookingsConsidered: total, attended, noShows, lateCancels, overduePayments, settledPayments, label,
    badgeEarned: attended >= rules.badgeMinAttended && noShows === 0 && lateCancels === 0 && overduePayments === 0,
    depositAdvised: noShows >= rules.depositNoShowThreshold,
  };
}

/** A patient cancellation counts as late when it happened less than `hours` before the visit. A provider or system cancellation never counts. */
export function isLateCancel(cancelledAt: Date, startsAt: Date, hours: number): boolean {
  return startsAt.getTime() - cancelledAt.getTime() < hours * 3600_000;
}

export function expiryOf(occurredAt: Date, windowMonths: number): Date {
  const d = new Date(occurredAt.getTime());
  d.setUTCMonth(d.getUTCMonth() + windowMonths);
  return d;
}

/** Provider keys: `<TYPE>:<registration or ->:<organisation>`. */
export const providerKeyOf = (type: string, registrationId: string | null | undefined, orgRef: string) => `${type}:${registrationId || '-'}:${orgRef}`;

/** The keys a signed product caller owns. Clinic: its own organisation (doctors, Nurse, Physio). Registered partners: their registration. */
export function ownsKey(caller: { product: string; orgRef: string }, key: string): boolean {
  const [type, reg, org] = key.split(':');
  if (caller.product === 'CLINIC') return ['CLINIC', 'NURSE', 'PHYSIO'].includes(type!) && reg === '-' && org === caller.orgRef;
  return type === caller.product && reg === caller.orgRef;
}

/** The deposit rule never applies to urgent or emergency visits; it only ever ADDS a deposit and never blocks or refuses a booking. */
export function depositRuleApplies(s: Pick<Summary, 'depositAdvised'>, urgency: Urgency | null | undefined): boolean {
  return s.depositAdvised && (urgency ?? 'ROUTINE') === 'ROUTINE';
}

/** Ops config validation: every number inside its bounds, both languages present for every wording key. Returns the problems (empty = valid). */
export function validateRules(r: Partial<RuleConfig>): string[] {
  const bad: string[] = [];
  for (const [k, [lo, hi]] of Object.entries(LIMITS)) {
    if (k === 'lateCancelHours') continue;
    const v = (r as Record<string, unknown>)[k];
    if (v !== undefined && (!Number.isInteger(v) || (v as number) < lo || (v as number) > hi)) bad.push(`${k} must be an integer ${lo}..${hi}`);
  }
  if (r.lateCancelHours !== undefined) {
    if (!r.lateCancelHours || typeof r.lateCancelHours !== 'object') bad.push('lateCancelHours must be an object');
    else for (const [t, h] of Object.entries(r.lateCancelHours)) {
      if (!(PROVIDER_TYPES as readonly string[]).includes(t)) bad.push(`lateCancelHours.${t} is not a provider type`);
      else if (!Number.isInteger(h) || h < LIMITS.lateCancelHours[0] || h > LIMITS.lateCancelHours[1]) bad.push(`lateCancelHours.${t} must be 0..168`);
    }
  }
  if (r.wording !== undefined) {
    for (const k of Object.keys(DEFAULT_WORDING)) {
      const w = (r.wording as Record<string, { en?: unknown; ar?: unknown }>)?.[k];
      if (!w || typeof w.en !== 'string' || typeof w.ar !== 'string' || !w.en.trim() || !w.ar.trim() || w.en.length > 120 || w.ar.length > 120) bad.push(`wording.${k} needs en and ar (1..120 characters)`);
    }
  }
  return bad;
}
