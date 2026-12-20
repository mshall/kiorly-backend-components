/**
 * Marketplace commission rules (Egypt launch drafts, 8 Dec 2026).
 *
 * Independent of COM-2 org-type rates and of Kiorly subscription prices. Draft rules never accrue;
 * only ACTIVE published versions apply. Publishing a rule does NOT enable patient collection or change
 * who collects money (Gate D / imaging sandbox stay).
 *
 * Basis: eligible service amount actually collected after discounts (PSP fees and delivery fees excluded).
 * Accrue only on completed+paid events; cancellations and no-shows are 0; refunds reverse proportionally.
 * Idempotent on (eventKey, eventType). Store applied rule version with every accrual.
 */
export const MX_SERVICES = [
  'CLINIC_IN_PERSON',
  'DENTAL_IN_PERSON',
  'ONLINE_CONSULTATION',
  'LAB_RADIOLOGY',
  'HOME_NURSING',
  'PHARMACY_MEDICATION',
] as const;
export type MxService = (typeof MX_SERVICES)[number];

export const MX_BOOKING_SOURCES = ['KIOREX_MARKETPLACE', 'KIORLY_DIRECT'] as const;
export type MxBookingSource = (typeof MX_BOOKING_SOURCES)[number];

/** FIRST_AT_FACILITY = patient not previously known to this facility (server attribution). REPEAT = known. ANY = ignore visit. */
export const MX_VISIT_KINDS = ['FIRST_AT_FACILITY', 'REPEAT_AT_FACILITY', 'ANY'] as const;
export type MxVisitKind = (typeof MX_VISIT_KINDS)[number];

export const MX_SCOPES = ['MARKET', 'FACILITY', 'PACKAGE', 'FACILITY_PACKAGE'] as const;
export type MxScope = (typeof MX_SCOPES)[number];

export const MX_STATUSES = ['DRAFT', 'PENDING', 'ACTIVE', 'REJECTED', 'SUPERSEDED', 'WITHDRAWN'] as const;
export type MxStatus = (typeof MX_STATUSES)[number];

export const MX_EVENTS = ['COMPLETED_PAID', 'CANCELLED', 'NO_SHOW', 'REFUND_PARTIAL', 'REFUND_FULL'] as const;
export type MxEvent = (typeof MX_EVENTS)[number];

export interface MxRuleSpec {
  market: string;
  service: MxService;
  bookingSource: MxBookingSource | 'ANY';
  visitKind: MxVisitKind;
  /** PERCENT of collected eligible service amount after discounts. */
  percentBps: number;
  /** Cap in minor units; null = none. Lab/rad market drafts require a package-level cap before ACTIVE. */
  capMinor: number | null;
  /** When true, an ACTIVE PACKAGE (or FACILITY_PACKAGE) override with capMinor set is required before accrual. */
  requiresPackageCap: boolean;
  /** Human eligibility note stored with the rule (not evaluated as code). */
  eligibilityNote: string;
}

export interface MxRuleRow {
  id: string;
  version: number;
  status: MxStatus;
  scope: MxScope;
  scopeRef: string | null;
  ruleKey: string;
  market: string;
  service: MxService;
  bookingSource: MxBookingSource | 'ANY';
  visitKind: MxVisitKind;
  percentBps: number;
  capMinor: number | null;
  requiresPackageCap: boolean;
  eligibilityNote: string;
  effectiveFrom: Date;
  effectiveTo: Date | null;
}

export interface MxCalcInput {
  market: string;
  service: MxService;
  bookingSource: MxBookingSource;
  /** Server-side: patient already known to this facility (not merely new to Kiorly). */
  patientKnownToFacility: boolean;
  /** Eligible service amount collected after discounts; excludes PSP and delivery fees. */
  collectedServiceMinor: number;
  event: MxEvent;
  /** For REFUND_*: positive amount being refunded of the eligible service basis. */
  refundServiceMinor?: number;
  /** Prior accrued commission for this booking (for proportional refund). */
  priorAccruedMinor?: number;
  priorBasisMinor?: number;
  at?: Date;
  facilityRef?: string | null;
  packageRef?: string | null;
}

export interface MxCalcResult {
  commissionMinor: number;
  basisMinor: number;
  ruleId: string | null;
  ruleVersion: number | null;
  ruleKey: string | null;
  reason: string;
}

const SCOPE_RANK: Record<MxScope, number> = { FACILITY_PACKAGE: 4, PACKAGE: 3, FACILITY: 2, MARKET: 1 };

const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;

/** Problems with a submitted marketplace rule spec. Empty = valid. */
export function mxRuleProblems(raw: unknown): string[] {
  const out: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['spec must be an object'];
  const o = raw as Record<string, unknown>;
  if (typeof o.market !== 'string' || !/^[A-Z]{2}$/.test(o.market)) out.push('market must be a 2-letter code');
  if (!(MX_SERVICES as readonly string[]).includes(o.service as string)) out.push('service is not a marketplace service');
  if (o.bookingSource !== 'ANY' && !(MX_BOOKING_SOURCES as readonly string[]).includes(o.bookingSource as string)) out.push('bookingSource must be KIOREX_MARKETPLACE, KIORLY_DIRECT or ANY');
  if (!(MX_VISIT_KINDS as readonly string[]).includes(o.visitKind as string)) out.push('visitKind must be FIRST_AT_FACILITY, REPEAT_AT_FACILITY or ANY');
  if (!isInt(o.percentBps, 0, 10_000)) out.push('percentBps must be an integer 0..10000');
  // D-62: a direct provider-generated booking never carries marketplace acquisition commission; a nonzero direct rule is refused at configuration time.
  if (o.bookingSource === 'KIORLY_DIRECT' && isInt(o.percentBps, 0, 10_000) && o.percentBps > 0) out.push('a KIORLY_DIRECT rule must have percentBps 0: direct provider-generated bookings carry no marketplace acquisition commission');
  if (o.capMinor != null && !isInt(o.capMinor, 0, 100_000_000)) out.push('capMinor must be a non-negative integer (minor units)');
  if (typeof o.requiresPackageCap !== 'boolean') out.push('requiresPackageCap must be boolean');
  if (typeof o.eligibilityNote !== 'string' || o.eligibilityNote.length < 1 || o.eligibilityNote.length > 500) out.push('eligibilityNote required (1..500)');
  return out;
}

export function parseMxRule(raw: unknown): MxRuleSpec {
  const o = raw as Record<string, unknown>;
  return {
    market: o.market as string,
    service: o.service as MxService,
    bookingSource: o.bookingSource as MxBookingSource | 'ANY',
    visitKind: o.visitKind as MxVisitKind,
    percentBps: o.percentBps as number,
    capMinor: o.capMinor == null ? null : (o.capMinor as number),
    requiresPackageCap: !!o.requiresPackageCap,
    eligibilityNote: String(o.eligibilityNote).slice(0, 500),
  };
}

/** Stable key for a market default service line (seed + editor identity). */
export const mxRuleKey = (s: Pick<MxRuleSpec, 'market' | 'service' | 'bookingSource' | 'visitKind'>): string =>
  `${s.market}:${s.service}:${s.bookingSource}:${s.visitKind}`;

/** Half-up percent then optional cap. */
export function mxAmountMinor(basisMinor: number, percentBps: number, capMinor: number | null): number {
  if (basisMinor <= 0 || percentBps <= 0) return 0;
  const exact = basisMinor * percentBps;
  let v = Math.floor(exact / 10_000 + 0.5);
  if (capMinor != null) v = Math.min(v, capMinor);
  return Math.max(0, v);
}

function visitMatches(rule: MxVisitKind, patientKnownToFacility: boolean): boolean {
  if (rule === 'ANY') return true;
  if (rule === 'FIRST_AT_FACILITY') return !patientKnownToFacility;
  return patientKnownToFacility;
}

function sourceMatches(rule: MxBookingSource | 'ANY', source: MxBookingSource): boolean {
  return rule === 'ANY' || rule === source;
}

function inWindow(r: MxRuleRow, at: Date): boolean {
  if (r.effectiveFrom.getTime() > at.getTime()) return false;
  if (r.effectiveTo && r.effectiveTo.getTime() <= at.getTime()) return false;
  return true;
}

function scopeMatches(r: MxRuleRow, facilityRef?: string | null, packageRef?: string | null): boolean {
  if (r.scope === 'MARKET') return true;
  if (r.scope === 'FACILITY') return !!facilityRef && r.scopeRef === facilityRef;
  if (r.scope === 'PACKAGE') return !!packageRef && r.scopeRef === packageRef;
  if (r.scope === 'FACILITY_PACKAGE') {
    if (!facilityRef || !packageRef || !r.scopeRef) return false;
    return r.scopeRef === `${facilityRef}::${packageRef}`;
  }
  return false;
}

/**
 * Deterministic precedence among ACTIVE rules in force:
 * 1) higher scope rank (facility+package > package > facility > market)
 * 2) more specific visitKind (FIRST/REPEAT beat ANY)
 * 3) more specific bookingSource (exact beats ANY)
 * 4) higher version, then newer effectiveFrom, then id
 */
export function pickMxRule(rows: readonly MxRuleRow[], i: MxCalcInput): MxRuleRow | null {
  const at = i.at ?? new Date();
  const candidates = rows.filter((r) =>
    r.status === 'ACTIVE'
    && r.market === i.market
    && r.service === i.service
    && inWindow(r, at)
    && sourceMatches(r.bookingSource, i.bookingSource)
    && visitMatches(r.visitKind, i.patientKnownToFacility)
    && scopeMatches(r, i.facilityRef, i.packageRef),
  );
  if (!candidates.length) return null;
  const visitScore = (v: MxVisitKind) => (v === 'ANY' ? 0 : 1);
  const sourceScore = (s: MxBookingSource | 'ANY') => (s === 'ANY' ? 0 : 1);
  candidates.sort((a, b) => {
    const sr = SCOPE_RANK[b.scope] - SCOPE_RANK[a.scope];
    if (sr) return sr;
    const vs = visitScore(b.visitKind) - visitScore(a.visitKind);
    if (vs) return vs;
    const ss = sourceScore(b.bookingSource) - sourceScore(a.bookingSource);
    if (ss) return ss;
    if (b.version !== a.version) return b.version - a.version;
    const ef = b.effectiveFrom.getTime() - a.effectiveFrom.getTime();
    if (ef) return ef;
    return a.id < b.id ? -1 : 1;
  });
  return candidates[0]!;
}

/**
 * Lab/rad market drafts set requiresPackageCap: an ACTIVE matching PACKAGE/FACILITY_PACKAGE
 * override with a non-null cap must win (or exist among candidates) before any accrual.
 */
export function packageCapReady(rule: MxRuleRow, rows: readonly MxRuleRow[], i: MxCalcInput): boolean {
  if (!rule.requiresPackageCap) return true;
  if ((rule.scope === 'PACKAGE' || rule.scope === 'FACILITY_PACKAGE') && rule.capMinor != null) return true;
  const at = i.at ?? new Date();
  return rows.some((r) =>
    r.status === 'ACTIVE'
    && r.market === i.market
    && r.service === i.service
    && (r.scope === 'PACKAGE' || r.scope === 'FACILITY_PACKAGE')
    && r.capMinor != null
    && inWindow(r, at)
    && scopeMatches(r, i.facilityRef, i.packageRef),
  );
}

/** Pure calculation. Draft/pending rules never apply (caller passes ACTIVE rows only via pick). */
export function calculateMarketplaceCommission(rows: readonly MxRuleRow[], i: MxCalcInput): MxCalcResult {
  if (i.event === 'CANCELLED' || i.event === 'NO_SHOW') {
    return { commissionMinor: 0, basisMinor: 0, ruleId: null, ruleVersion: null, ruleKey: null, reason: i.event };
  }
  if (i.event === 'REFUND_FULL' || i.event === 'REFUND_PARTIAL') {
    const prior = Math.max(0, i.priorAccruedMinor ?? 0);
    const priorBasis = Math.max(0, i.priorBasisMinor ?? 0);
    const refund = Math.max(0, i.refundServiceMinor ?? (i.event === 'REFUND_FULL' ? priorBasis : 0));
    if (prior === 0 || priorBasis === 0 || refund === 0) {
      return { commissionMinor: 0, basisMinor: 0, ruleId: null, ruleVersion: null, ruleKey: null, reason: 'REFUND_NOTHING_TO_REVERSE' };
    }
    const reverse = i.event === 'REFUND_FULL' || refund >= priorBasis
      ? prior
      : Math.min(prior, Math.floor((prior * refund) / priorBasis + 0.5));
    return { commissionMinor: -reverse, basisMinor: -Math.min(refund, priorBasis), ruleId: null, ruleVersion: null, ruleKey: null, reason: i.event };
  }

  // Direct Kiorly bookings are always 0% even when the facility also uses Kiorly.
  if (i.bookingSource === 'KIORLY_DIRECT') {
    return { commissionMinor: 0, basisMinor: Math.max(0, i.collectedServiceMinor), ruleId: null, ruleVersion: null, ruleKey: null, reason: 'KIORLY_DIRECT' };
  }

  const rule = pickMxRule(rows, i);
  if (!rule) {
    return { commissionMinor: 0, basisMinor: Math.max(0, i.collectedServiceMinor), ruleId: null, ruleVersion: null, ruleKey: null, reason: 'NO_ACTIVE_RULE' };
  }
  if (!packageCapReady(rule, rows, i)) {
    return { commissionMinor: 0, basisMinor: Math.max(0, i.collectedServiceMinor), ruleId: rule.id, ruleVersion: rule.version, ruleKey: rule.ruleKey, reason: 'PACKAGE_CAP_REQUIRED' };
  }

  const basis = Math.max(0, i.collectedServiceMinor);
  const commissionMinor = mxAmountMinor(basis, rule.percentBps, rule.capMinor);
  return { commissionMinor, basisMinor: basis, ruleId: rule.id, ruleVersion: rule.version, ruleKey: rule.ruleKey, reason: 'MATCHED' };
}

/** Egypt launch proposed rules — seeded as DRAFT only. */
export const EGP = (pounds: number) => pounds * 100;

export const EG_MARKETPLACE_DRAFTS: Array<MxRuleSpec & { ruleKey: string }> = [
  {
    market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIOREX_MARKETPLACE', visitKind: 'FIRST_AT_FACILITY',
    percentBps: 1500, capMinor: EGP(150), requiresPackageCap: false,
    eligibilityNote: 'First completed, paid Kiorly booking for a patient new to the facility. Consultation fee only. Repeat visits 0%.',
    ruleKey: 'EG:CLINIC_IN_PERSON:KIOREX_MARKETPLACE:FIRST_AT_FACILITY',
  },
  {
    market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIOREX_MARKETPLACE', visitKind: 'REPEAT_AT_FACILITY',
    percentBps: 0, capMinor: null, requiresPackageCap: false,
    eligibilityNote: 'Repeat visits to the same facility are 0%.',
    ruleKey: 'EG:CLINIC_IN_PERSON:KIOREX_MARKETPLACE:REPEAT_AT_FACILITY',
  },
  {
    market: 'EG', service: 'DENTAL_IN_PERSON', bookingSource: 'KIOREX_MARKETPLACE', visitKind: 'FIRST_AT_FACILITY',
    percentBps: 1500, capMinor: EGP(150), requiresPackageCap: false,
    eligibilityNote: 'First completed, paid Kiorly booking for a patient new to the dental facility. Consultation fee only.',
    ruleKey: 'EG:DENTAL_IN_PERSON:KIOREX_MARKETPLACE:FIRST_AT_FACILITY',
  },
  {
    market: 'EG', service: 'DENTAL_IN_PERSON', bookingSource: 'KIOREX_MARKETPLACE', visitKind: 'REPEAT_AT_FACILITY',
    percentBps: 0, capMinor: null, requiresPackageCap: false,
    eligibilityNote: 'Repeat dental visits to the same facility are 0%.',
    ruleKey: 'EG:DENTAL_IN_PERSON:KIOREX_MARKETPLACE:REPEAT_AT_FACILITY',
  },
  {
    market: 'EG', service: 'ONLINE_CONSULTATION', bookingSource: 'KIOREX_MARKETPLACE', visitKind: 'ANY',
    percentBps: 1500, capMinor: null, requiresPackageCap: false,
    eligibilityNote: 'Each completed, paid consultation when Kiorly operates booking, payment, and the session.',
    ruleKey: 'EG:ONLINE_CONSULTATION:KIOREX_MARKETPLACE:ANY',
  },
  {
    market: 'EG', service: 'LAB_RADIOLOGY', bookingSource: 'KIOREX_MARKETPLACE', visitKind: 'ANY',
    percentBps: 800, capMinor: null, requiresPackageCap: true,
    eligibilityNote: 'Completed, paid eligible packages only. Require an agreed EGP cap per package before activating its rule.',
    ruleKey: 'EG:LAB_RADIOLOGY:KIOREX_MARKETPLACE:ANY',
  },
  {
    market: 'EG', service: 'HOME_NURSING', bookingSource: 'KIOREX_MARKETPLACE', visitKind: 'ANY',
    percentBps: 1200, capMinor: null, requiresPackageCap: false,
    eligibilityNote: 'Completed, paid visit coordinated through Kiorly.',
    ruleKey: 'EG:HOME_NURSING:KIOREX_MARKETPLACE:ANY',
  },
  {
    market: 'EG', service: 'PHARMACY_MEDICATION', bookingSource: 'KIOREX_MARKETPLACE', visitKind: 'ANY',
    percentBps: 0, capMinor: null, requiresPackageCap: false,
    eligibilityNote: '0% on medication value. Delivery fees are separate when delivery is requested.',
    ruleKey: 'EG:PHARMACY_MEDICATION:KIOREX_MARKETPLACE:ANY',
  },
  // Explicit zero for direct Kiorly across services that otherwise have marketplace rates (clinic line as marker; calc short-circuits on source).
  {
    market: 'EG', service: 'CLINIC_IN_PERSON', bookingSource: 'KIORLY_DIRECT', visitKind: 'ANY',
    percentBps: 0, capMinor: null, requiresPackageCap: false,
    eligibilityNote: 'Direct Kiorly bookings are 0% even when the facility also uses Kiorly marketplace.',
    ruleKey: 'EG:CLINIC_IN_PERSON:KIORLY_DIRECT:ANY',
  },
];
