/**
 * OPS-03 — Renewal and Retention Management (Final Directive §31).
 *
 * Pure contracts (no Nest, no Prisma, no clock reads). Integrates FIN-01 billing
 * read projections with Customer Success–owned notes. Never invents subscription
 * or renewal dates: billing fields stay UNAVAILABLE until a signed product
 * billing-projection API exists; CS-recorded dates are labelled separately.
 */

import {
  BILLING_VERTICAL_SOURCES,
  unavailableSubscriptionProjection,
  type BillingSubscriptionProjection,
  type BillingVertical,
} from './billing-read-contracts';
import { CS_THRESHOLDS, type CsOrgRow } from './control-center-customer-success';

export const RR_ENABLE_ENV = 'CONTROL_CENTER_RENEWAL_RETENTION_ENABLED';

/** OFF by default: only an explicit true / 1 / on enables OPS-03 surfaces. */
export function renewalRetentionEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[RR_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function renewalRetentionDenial(env: NodeJS.ProcessEnv = process.env): {
  code: 'FEATURE_DISABLED';
  key: string;
  scope: 'env';
  message: string;
} | null {
  if (renewalRetentionEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: RR_ENABLE_ENV,
    scope: 'env',
    message: `Renewal & Retention is off (set ${RR_ENABLE_ENV}=true to enable)`,
  };
}

/** Who owns the value shown in CS / Business Control Center. */
export type FieldAuthority = 'BILLING_AUTHORITATIVE' | 'CS_RECORDED' | 'UNAVAILABLE';

export interface LifecycleField<T = string | number | boolean | null> {
  value: T | null;
  authority: FieldAuthority;
  reasonCode: string | null;
  limitation: string | null;
  source: string;
}

export const LIFECYCLE_NOTE_KINDS = [
  'RENEWAL_NOTE',
  'TRIAL_CONVERSION_NOTE',
  'CANCEL_REASON',
  'CHURN_REASON',
  'DOWNGRADE_REASON',
  'RETENTION_OFFER',
  'EXPANSION_OPPORTUNITY',
  'PAYMENT_FAILURE_FOLLOWUP',
  'GRACE_FOLLOWUP',
] as const;
export type LifecycleNoteKind = (typeof LIFECYCLE_NOTE_KINDS)[number];

export const LIFECYCLE_NOTE_STATUSES = ['OPEN', 'APPROVED', 'DECLINED', 'EXPIRED', 'DONE', 'CANCELLED'] as const;
export type LifecycleNoteStatus = (typeof LIFECYCLE_NOTE_STATUSES)[number];

/** Reason codes for CS-recorded lifecycle notes (not product billing SoT). */
export const CS_LIFECYCLE_REASON_CODES = [
  'PRICE',
  'MISSING_FEATURE',
  'COMPETITOR',
  'LOW_ADOPTION',
  'SUPPORT_EXPERIENCE',
  'BUDGET',
  'CONTRACT_TERM',
  'PAYMENT_ISSUE',
  'SEASONAL',
  'OTHER',
] as const;

export const RR_REPORT_KINDS = ['calendar', 'trials', 'retention', 'churn'] as const;
export type RrReportKind = (typeof RR_REPORT_KINDS)[number];

const DAY = 86_400_000;
const daysBetween = (fromMs: number, toIso: string) => Math.floor((Date.parse(toIso) - fromMs) / DAY);

export function unavailableField<T = never>(
  source: string,
  reasonCode: string,
  limitation: string,
): LifecycleField<T> {
  return { value: null, authority: 'UNAVAILABLE', reasonCode, limitation, source };
}

export function csRecordedField<T>(value: T | null, source: string): LifecycleField<T> {
  return {
    value,
    authority: 'CS_RECORDED',
    reasonCode: value == null ? 'CS_DATE_NOT_RECORDED' : null,
    limitation:
      value == null
        ? 'Customer Success has not recorded this date; it is not a product billing fact.'
        : 'Manual CS note — not the product billing system of record.',
    source,
  };
}

export function billingAuthoritativeField<T>(
  value: T | null,
  source: string,
  extras?: { reasonCode?: string | null; limitation?: string | null },
): LifecycleField<T> {
  return {
    value,
    authority: 'BILLING_AUTHORITATIVE',
    reasonCode: extras?.reasonCode ?? null,
    limitation: extras?.limitation ?? null,
    source,
  };
}

/** Documented field catalogue: what Marketplace can show today vs UNAVAILABLE. */
export const LIFECYCLE_FIELD_CATALOGUE: ReadonlyArray<{
  field: string;
  authorityToday: FieldAuthority;
  reasonCode: string | null;
  limitation: string;
  executiveMetricHook: string | null;
}> = [
  {
    field: 'renewalAt',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SIGNED_BILLING_PROJECTION_READ',
    limitation:
      'Product Subscription / OrgSubscription owns renewalAt. Marketplace FIN-01 per-org projection is empty until partner APIs exist. CS may record renewalDueAt separately.',
    executiveMetricHook: 'subscription.contractedRecurringAuthoritativeMinor',
  },
  {
    field: 'trialEndsAt',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SIGNED_BILLING_PROJECTION_READ',
    limitation: 'Trial end is owned by product billing SoT; CS may record trialEndsAt as a manual note.',
    executiveMetricHook: 'subscription.trialCount',
  },
  {
    field: 'subscriptionStatus',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SIGNED_BILLING_PROJECTION_READ',
    limitation: 'ACTIVE / TRIALING / PAST_DUE / GRACE / CANCELLED live in product billing.',
    executiveMetricHook: 'subscription.activePaidCount',
  },
  {
    field: 'gracePeriodEndsAt',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SIGNED_BILLING_PROJECTION_READ',
    limitation: 'Grace windows are product dunning state; never invent a grace end date.',
    executiveMetricHook: null,
  },
  {
    field: 'paymentFailureAt',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SIGNED_BILLING_PROJECTION_READ',
    limitation: 'Payment failures are owned by product billing / Pay MIT charge events.',
    executiveMetricHook: 'subscription.cashSaasMinor',
  },
  {
    field: 'cancelReason',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SUBSCRIPTION_EVENT_PROJECTION',
    limitation:
      'Product cancel reasons are unavailable. CS may record CANCEL_REASON notes (CS_RECORDED only).',
    executiveMetricHook: 'subscription.churnedMrrMinor',
  },
  {
    field: 'churnReason',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SUBSCRIPTION_EVENT_PROJECTION',
    limitation: 'Authoritative churn reasons need product events; CS notes are labelled CS_RECORDED.',
    executiveMetricHook: 'subscription.churnedMrrMinor',
  },
  {
    field: 'downgradeReason',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SUBSCRIPTION_EVENT_PROJECTION',
    limitation: 'Plan downgrades are product billing events; CS may record DOWNGRADE_REASON notes.',
    executiveMetricHook: 'subscription.contractionMrrMinor',
  },
  {
    field: 'approvedRetentionOffer',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_PRODUCT_RETENTION_OFFER_API',
    limitation:
      'Product-approved commercial retention offers are unavailable. CS may record RETENTION_OFFER rows as CS_RECORDED workflow state.',
    executiveMetricHook: 'subscription.contractionMrrMinor',
  },
  {
    field: 'upgradeExpansionOpportunity',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_SUBSCRIPTION_COHORT_SNAPSHOTS',
    limitation: 'Expansion MRR / opportunities need product cohort snapshots (FIN-01). CS may note EXPANSION_OPPORTUNITY.',
    executiveMetricHook: 'subscription.expansionMrrMinor',
  },
  {
    field: 'trialConversion',
    authorityToday: 'UNAVAILABLE',
    reasonCode: 'NO_STATUS_BREAKDOWN_IN_PLANS_OVERVIEW',
    limitation: 'Trial→paid conversion needs product subscription status history.',
    executiveMetricHook: 'subscription.trialCount',
  },
  {
    field: 'cs.renewalDueAt',
    authorityToday: 'CS_RECORDED',
    reasonCode: null,
    limitation: 'Manual CS date on CustomerSuccessAccount — not billing SoT.',
    executiveMetricHook: null,
  },
  {
    field: 'cs.trialEndsAt',
    authorityToday: 'CS_RECORDED',
    reasonCode: null,
    limitation: 'Manual CS date on CustomerSuccessAccount — not billing SoT.',
    executiveMetricHook: null,
  },
];

export interface CsDateInputs {
  renewalDueAt: string | null;
  trialEndsAt: string | null;
}

export interface LifecycleNoteRow {
  id: string;
  orgRef: string;
  kind: LifecycleNoteKind;
  status: LifecycleNoteStatus;
  reasonCode: string | null;
  title: string;
  detail: string | null;
  offerExpiresAt: string | null;
  followUpTaskId: string | null;
  createdAt: string;
  updatedAt: string;
  revision: number;
}

/**
 * Map a FIN-01 projection (today always UNAVAILABLE per-org) into lifecycle billing fields.
 * When a future partner API fills renewalAt / trialEndsAt / status, those become BILLING_AUTHORITATIVE.
 */
export function billingLifecycleFromProjection(p: BillingSubscriptionProjection): {
  renewalAt: LifecycleField<string>;
  trialEndsAt: LifecycleField<string>;
  subscriptionStatus: LifecycleField<string>;
  gracePeriodEndsAt: LifecycleField<string>;
  paymentFailureAt: LifecycleField<string>;
  cancelExpandContract: LifecycleField<{
    cancelAtPeriodEnd: boolean | null;
    expansionMinor: number | null;
    contractionMinor: number | null;
  }>;
  contractedRecurringMinor: LifecycleField<number>;
  vertical: BillingVertical;
  product: string;
  reasonCode: string | null;
  limitation: string;
} {
  const billingSource = `FIN-01 ${p.schema} / ${p.vertical}`;
  const isAuth =
    p.authority === 'authoritative' &&
    p.subscriptionStatus !== 'UNAVAILABLE' &&
    p.revenueKind === 'contracted_authoritative';

  const dateField = (iso: string | null, field: string): LifecycleField<string> => {
    if (isAuth && iso) {
      return billingAuthoritativeField(iso, billingSource);
    }
    const cat = LIFECYCLE_FIELD_CATALOGUE.find((c) => c.field === field)!;
    return unavailableField(billingSource, p.reasonCode ?? cat.reasonCode!, p.limitation || cat.limitation);
  };

  return {
    renewalAt: dateField(p.renewalAt, 'renewalAt'),
    trialEndsAt: dateField(p.trialEndsAt, 'trialEndsAt'),
    subscriptionStatus: isAuth
      ? billingAuthoritativeField(p.subscriptionStatus, billingSource)
      : unavailableField(
          billingSource,
          p.reasonCode ?? 'NO_SIGNED_BILLING_PROJECTION_READ',
          p.limitation,
        ),
    gracePeriodEndsAt: unavailableField(
      billingSource,
      'NO_SIGNED_BILLING_PROJECTION_READ',
      LIFECYCLE_FIELD_CATALOGUE.find((c) => c.field === 'gracePeriodEndsAt')!.limitation,
    ),
    paymentFailureAt: unavailableField(
      billingSource,
      'NO_SIGNED_BILLING_PROJECTION_READ',
      LIFECYCLE_FIELD_CATALOGUE.find((c) => c.field === 'paymentFailureAt')!.limitation,
    ),
    cancelExpandContract:
      isAuth && p.cancelExpandContract
        ? billingAuthoritativeField(p.cancelExpandContract, billingSource)
        : unavailableField(
            billingSource,
            'NO_SUBSCRIPTION_EVENT_PROJECTION',
            'cancel / expand / contract events are not projected from Marketplace today',
          ),
    contractedRecurringMinor: isAuth
      ? billingAuthoritativeField(p.contractedRecurringMinor, billingSource)
      : unavailableField(billingSource, p.reasonCode ?? 'NO_SIGNED_BILLING_PROJECTION_READ', p.limitation),
    vertical: p.vertical,
    product: p.product,
    reasonCode: p.reasonCode,
    limitation: p.limitation,
  };
}

export interface OrgLifecycleSnapshot {
  schema: 'kiorly.renewal-retention-org.v1';
  asOf: string;
  orgRef: string;
  market: string;
  name: string | null;
  nameAr: string | null;
  ownerSub: string | null;
  health: string | null;
  /** Manual CS dates — never presented as billing SoT. */
  csDates: {
    renewalDueAt: LifecycleField<string>;
    trialEndsAt: LifecycleField<string>;
    daysToRenewal: number | null;
    daysToTrialEnd: number | null;
  };
  /** FIN-01-backed billing lifecycle (authoritative only when product projection exists). */
  billing: ReturnType<typeof billingLifecycleFromProjection>;
  /** Unavailable slots for product-owned reason / offer fields. */
  unavailableProductFields: ReadonlyArray<{
    field: string;
    reasonCode: string;
    limitation: string;
    value: null;
    executiveMetricHook: string | null;
  }>;
  /** CS-owned lifecycle notes (always CS_RECORDED). */
  notes: ReadonlyArray<LifecycleNoteRow & { authority: 'CS_RECORDED' }>;
  executiveMetricHooks: ReadonlyArray<{ key: string; href: string; labelEn: string; labelAr: string }>;
  guards: {
    neverInventSubscriptionDates: true;
    distinguishCsNotesFromBillingState: true;
    noCompetingLedger: true;
  };
}

export function assembleOrgLifecycleSnapshot(input: {
  orgRef: string;
  market: string;
  name: string | null;
  nameAr: string | null;
  ownerSub: string | null;
  health: string | null;
  csDates: CsDateInputs;
  /** Optional FIN-01 projection for a guessed vertical; default Clinic UNAVAILABLE slot. */
  billingProjection?: BillingSubscriptionProjection | null;
  verticalHint?: BillingVertical;
  notes?: readonly LifecycleNoteRow[];
  asOf?: Date;
}): OrgLifecycleSnapshot {
  const asOf = input.asOf ?? new Date();
  const nowMs = asOf.getTime();
  const projection =
    input.billingProjection ??
    unavailableSubscriptionProjection(input.verticalHint ?? 'CLINIC', asOf, {
      country: input.market,
    });
  const billing = billingLifecycleFromProjection(projection);
  const renewalCs = csRecordedField(input.csDates.renewalDueAt, 'CustomerSuccessAccount.renewalDueAt');
  const trialCs = csRecordedField(input.csDates.trialEndsAt, 'CustomerSuccessAccount.trialEndsAt');

  const unavailableProductFields = LIFECYCLE_FIELD_CATALOGUE.filter(
    (c) => c.authorityToday === 'UNAVAILABLE' && !c.field.startsWith('cs.'),
  ).map((c) => ({
    field: c.field,
    reasonCode: c.reasonCode!,
    limitation: c.limitation,
    value: null as null,
    executiveMetricHook: c.executiveMetricHook,
  }));

  return {
    schema: 'kiorly.renewal-retention-org.v1',
    asOf: asOf.toISOString(),
    orgRef: input.orgRef,
    market: input.market,
    name: input.name,
    nameAr: input.nameAr,
    ownerSub: input.ownerSub,
    health: input.health,
    csDates: {
      renewalDueAt: renewalCs,
      trialEndsAt: trialCs,
      daysToRenewal: input.csDates.renewalDueAt ? daysBetween(nowMs, input.csDates.renewalDueAt) : null,
      daysToTrialEnd: input.csDates.trialEndsAt ? daysBetween(nowMs, input.csDates.trialEndsAt) : null,
    },
    billing,
    unavailableProductFields,
    notes: (input.notes ?? []).map((n) => ({ ...n, authority: 'CS_RECORDED' as const })),
    executiveMetricHooks: renewalRetentionExecutiveHooks(),
    guards: {
      neverInventSubscriptionDates: true,
      distinguishCsNotesFromBillingState: true,
      noCompetingLedger: true,
    },
  };
}

export interface CalendarEntry {
  orgRef: string;
  name: string | null;
  market: string;
  ownerSub: string | null;
  health: string | null;
  kind: 'RENEWAL' | 'TRIAL_END';
  at: string;
  daysUntil: number;
  /** Always CS_RECORDED today — billing renewalAt is UNAVAILABLE. */
  authority: 'CS_RECORDED';
  source: string;
}

/** Build a renewal calendar solely from CS-recorded dates (never from invented billing dates). */
export function buildRenewalCalendar(
  rows: ReadonlyArray<{
    orgRef: string;
    name: string | null;
    market: string;
    ownerSub: string | null;
    health: string | null;
    renewalDueAt: string | null;
    trialEndsAt: string | null;
  }>,
  now: Date,
  horizonDays: number = CS_THRESHOLDS.reportHorizonDays,
): CalendarEntry[] {
  const nowMs = now.getTime();
  const out: CalendarEntry[] = [];
  for (const r of rows) {
    if (r.renewalDueAt) {
      const d = daysBetween(nowMs, r.renewalDueAt);
      if (d <= horizonDays) {
        out.push({
          orgRef: r.orgRef,
          name: r.name,
          market: r.market,
          ownerSub: r.ownerSub,
          health: r.health,
          kind: 'RENEWAL',
          at: r.renewalDueAt,
          daysUntil: d,
          authority: 'CS_RECORDED',
          source: 'CustomerSuccessAccount.renewalDueAt',
        });
      }
    }
    if (r.trialEndsAt) {
      const d = daysBetween(nowMs, r.trialEndsAt);
      if (d <= horizonDays) {
        out.push({
          orgRef: r.orgRef,
          name: r.name,
          market: r.market,
          ownerSub: r.ownerSub,
          health: r.health,
          kind: 'TRIAL_END',
          at: r.trialEndsAt,
          daysUntil: d,
          authority: 'CS_RECORDED',
          source: 'CustomerSuccessAccount.trialEndsAt',
        });
      }
    }
  }
  return out.sort(
    (a, b) => a.daysUntil - b.daysUntil || a.orgRef.localeCompare(b.orgRef) || a.kind.localeCompare(b.kind),
  );
}

export interface RenewalRetentionOverview {
  schema: 'kiorly.renewal-retention-overview.v1';
  asOf: string;
  enabled: true;
  horizonDays: number;
  summary: {
    upcomingRenewalsCs: number;
    expiringTrialsCs: number;
    pastDueCs: number;
    openRetentionOffersCs: number;
    openChurnReasonsCs: number;
    /** Product billing calendar count — always null until projections exist. */
    upcomingRenewalsBilling: null;
    trialConversionRate: null;
    paymentFailures: null;
    gracePeriods: null;
  };
  summaryAuthority: Record<string, FieldAuthority>;
  calendar: CalendarEntry[];
  fieldCatalogue: typeof LIFECYCLE_FIELD_CATALOGUE;
  billingVerticalSummary: ReturnType<typeof summariseBillingForRenewals>;
  unavailable: ReadonlyArray<{ field: string; reasonCode: string; limitation: string; value: null }>;
  executiveMetricHooks: ReturnType<typeof renewalRetentionExecutiveHooks>;
  guards: OrgLifecycleSnapshot['guards'];
}

export function summariseBillingForRenewals() {
  return BILLING_VERTICAL_SOURCES.map((s) => ({
    vertical: s.vertical,
    product: s.product,
    perOrgProjection: s.perOrgProjection,
    reasonCode: s.reasonCode,
    renewalAt: s.perOrgProjection === 'available' ? ('BILLING_AUTHORITATIVE' as const) : ('UNAVAILABLE' as const),
  }));
}

export function assembleRenewalRetentionOverview(input: {
  rows: ReadonlyArray<CsOrgRow & { market: string }>;
  noteCounts?: { retentionOffersOpen: number; churnReasonsOpen: number };
  asOf?: Date;
  horizonDays?: number;
}): RenewalRetentionOverview {
  const asOf = input.asOf ?? new Date();
  const horizon = input.horizonDays ?? CS_THRESHOLDS.reportHorizonDays;
  const calendar = buildRenewalCalendar(input.rows, asOf, horizon);
  const upcomingRenewalsCs = calendar.filter((c) => c.kind === 'RENEWAL' && c.daysUntil >= 0).length;
  const expiringTrialsCs = calendar.filter((c) => c.kind === 'TRIAL_END' && c.daysUntil >= 0).length;
  const pastDueCs = calendar.filter((c) => c.daysUntil < 0).length;

  const unavailable = LIFECYCLE_FIELD_CATALOGUE.filter((c) => c.authorityToday === 'UNAVAILABLE').map((c) => ({
    field: c.field,
    reasonCode: c.reasonCode!,
    limitation: c.limitation,
    value: null as null,
  }));

  return {
    schema: 'kiorly.renewal-retention-overview.v1',
    asOf: asOf.toISOString(),
    enabled: true,
    horizonDays: horizon,
    summary: {
      upcomingRenewalsCs,
      expiringTrialsCs,
      pastDueCs,
      openRetentionOffersCs: input.noteCounts?.retentionOffersOpen ?? 0,
      openChurnReasonsCs: input.noteCounts?.churnReasonsOpen ?? 0,
      upcomingRenewalsBilling: null,
      trialConversionRate: null,
      paymentFailures: null,
      gracePeriods: null,
    },
    summaryAuthority: {
      upcomingRenewalsCs: 'CS_RECORDED',
      expiringTrialsCs: 'CS_RECORDED',
      pastDueCs: 'CS_RECORDED',
      openRetentionOffersCs: 'CS_RECORDED',
      openChurnReasonsCs: 'CS_RECORDED',
      upcomingRenewalsBilling: 'UNAVAILABLE',
      trialConversionRate: 'UNAVAILABLE',
      paymentFailures: 'UNAVAILABLE',
      gracePeriods: 'UNAVAILABLE',
    },
    calendar,
    fieldCatalogue: LIFECYCLE_FIELD_CATALOGUE,
    billingVerticalSummary: summariseBillingForRenewals(),
    unavailable,
    executiveMetricHooks: renewalRetentionExecutiveHooks(),
    guards: {
      neverInventSubscriptionDates: true,
      distinguishCsNotesFromBillingState: true,
      noCompetingLedger: true,
    },
  };
}

export function renewalRetentionExecutiveHooks() {
  return [
    {
      key: 'subscription.churnedMrrMinor',
      href: '/control-center/executive',
      labelEn: 'Executive churned MRR (unavailable until cohort snapshots)',
      labelAr: 'إيرادات الإلغاء التنفيذية (غير متاحة حتى لقطات الأفواج)',
    },
    {
      key: 'subscription.expansionMrrMinor',
      href: '/control-center/executive',
      labelEn: 'Executive expansion MRR (unavailable)',
      labelAr: 'إيرادات التوسع التنفيذية (غير متاحة)',
    },
    {
      key: 'subscription.trialCount',
      href: '/control-center/executive',
      labelEn: 'Executive trial count (unavailable)',
      labelAr: 'عدد التجارب التنفيذية (غير متاح)',
    },
    {
      key: 'billing-subscriptions',
      href: '/control-center/billing-subscriptions',
      labelEn: 'FIN-01 billing read contracts',
      labelAr: 'عقود قراءة الفوترة FIN-01',
    },
    {
      key: 'customer-success',
      href: '/control-center/customer-success',
      labelEn: 'Customer Success portfolio',
      labelAr: 'محفظة نجاح العملاء',
    },
  ] as const;
}

/** Drilldowns added to the executive dashboard hook list. */
export function renewalRetentionExecDrilldowns(): Array<{
  key: string;
  href: string;
  labelEn: string;
  labelAr: string;
  product: 'business';
}> {
  return [
    {
      key: 'renewals',
      href: '/control-center/renewals',
      labelEn: 'Renewals & retention',
      labelAr: 'التجديد والاحتفاظ',
      product: 'business',
    },
  ];
}

const oneOf = <T extends string>(list: readonly T[], v: unknown): T | null => {
  const s = typeof v === 'string' ? v.trim().toUpperCase() : '';
  return (list as readonly string[]).includes(s) ? (s as T) : null;
};

export type NoteInputError = { code: string; message: string; status?: number };

export interface NewLifecycleNote {
  kind: LifecycleNoteKind;
  status: LifecycleNoteStatus;
  reasonCode: string | null;
  title: string;
  detail: string | null;
  offerExpiresAt: Date | null;
}

export function parseLifecycleNote(b: Record<string, unknown>): NewLifecycleNote | NoteInputError {
  const kind = oneOf(LIFECYCLE_NOTE_KINDS, b.kind);
  if (!kind) return { code: 'KIND_INVALID', message: `kind must be one of ${LIFECYCLE_NOTE_KINDS.join(', ')}` };
  const status = oneOf(LIFECYCLE_NOTE_STATUSES, b.status ?? 'OPEN') ?? 'OPEN';
  const title = typeof b.title === 'string' ? b.title.trim() : '';
  if (title.length < 3 || title.length > 160) return { code: 'TITLE_INVALID', message: 'title must be 3–160 characters' };
  const detail = typeof b.detail === 'string' && b.detail.trim() ? b.detail.trim().slice(0, 2000) : null;
  let reasonCode: string | null = null;
  if (
    kind === 'CANCEL_REASON' ||
    kind === 'CHURN_REASON' ||
    kind === 'DOWNGRADE_REASON' ||
    kind === 'PAYMENT_FAILURE_FOLLOWUP'
  ) {
    reasonCode = oneOf(CS_LIFECYCLE_REASON_CODES, b.reasonCode);
    if (!reasonCode) {
      return {
        code: 'REASON_REQUIRED',
        message: `reasonCode must be one of ${CS_LIFECYCLE_REASON_CODES.join(', ')}`,
      };
    }
  } else if (b.reasonCode != null && b.reasonCode !== '') {
    reasonCode = oneOf(CS_LIFECYCLE_REASON_CODES, b.reasonCode);
    if (!reasonCode) return { code: 'REASON_INVALID', message: 'reasonCode is invalid' };
  }
  let offerExpiresAt: Date | null = null;
  if (b.offerExpiresAt != null && b.offerExpiresAt !== '') {
    offerExpiresAt = new Date(String(b.offerExpiresAt));
    if (Number.isNaN(offerExpiresAt.getTime())) return { code: 'OFFER_EXPIRES_INVALID', message: 'offerExpiresAt must be an ISO date' };
  }
  if (kind === 'RETENTION_OFFER' && status === 'APPROVED' && !offerExpiresAt) {
    // Allowed — expiry optional; product commercial offers remain UNAVAILABLE separately.
  }
  return { kind, status, reasonCode, title, detail, offerExpiresAt };
}

export interface NotePatch {
  status?: LifecycleNoteStatus;
  reasonCode?: string | null;
  title?: string;
  detail?: string | null;
  offerExpiresAt?: Date | null;
}

export function planLifecycleNotePatch(
  row: { revision: number; status: string },
  b: Record<string, unknown>,
): { patch: NotePatch } | NoteInputError {
  if (typeof b.revision !== 'number' || b.revision !== row.revision) {
    return { code: 'REVISION_CONFLICT', message: 'The note changed since you loaded it; reload and retry', status: 409 };
  }
  const patch: NotePatch = {};
  if (b.status !== undefined) {
    const s = oneOf(LIFECYCLE_NOTE_STATUSES, b.status);
    if (!s) return { code: 'STATUS_INVALID', message: `status must be one of ${LIFECYCLE_NOTE_STATUSES.join(', ')}` };
    patch.status = s;
  }
  if (b.reasonCode !== undefined) {
    if (b.reasonCode === null || b.reasonCode === '') patch.reasonCode = null;
    else {
      const r = oneOf(CS_LIFECYCLE_REASON_CODES, b.reasonCode);
      if (!r) return { code: 'REASON_INVALID', message: 'reasonCode is invalid' };
      patch.reasonCode = r;
    }
  }
  if (b.title !== undefined) {
    const title = typeof b.title === 'string' ? b.title.trim() : '';
    if (title.length < 3 || title.length > 160) return { code: 'TITLE_INVALID', message: 'title must be 3–160 characters' };
    patch.title = title;
  }
  if (b.detail !== undefined) {
    patch.detail = b.detail === null || b.detail === '' ? null : String(b.detail).trim().slice(0, 2000);
  }
  if (b.offerExpiresAt !== undefined) {
    if (b.offerExpiresAt === null || b.offerExpiresAt === '') patch.offerExpiresAt = null;
    else {
      const d = new Date(String(b.offerExpiresAt));
      if (Number.isNaN(d.getTime())) return { code: 'OFFER_EXPIRES_INVALID', message: 'offerExpiresAt must be an ISO date' };
      patch.offerExpiresAt = d;
    }
  }
  if (!Object.keys(patch).length) return { code: 'NOTHING_TO_CHANGE', message: 'No change requested' };
  return { patch };
}

/** Authorized follow-up: map a note kind to a CS task category. */
export function followUpCategoryFor(kind: LifecycleNoteKind): 'RENEWAL' | 'TRIAL' | 'SUPPORT' | 'OTHER' {
  if (kind === 'TRIAL_CONVERSION_NOTE') return 'TRIAL';
  if (
    kind === 'RENEWAL_NOTE' ||
    kind === 'RETENTION_OFFER' ||
    kind === 'CANCEL_REASON' ||
    kind === 'CHURN_REASON' ||
    kind === 'DOWNGRADE_REASON' ||
    kind === 'EXPANSION_OPPORTUNITY'
  ) {
    return 'RENEWAL';
  }
  if (kind === 'PAYMENT_FAILURE_FOLLOWUP' || kind === 'GRACE_FOLLOWUP') return 'SUPPORT';
  return 'OTHER';
}

export function buildRrReport(
  kind: RrReportKind,
  i: {
    overview: RenewalRetentionOverview;
    notes: ReadonlyArray<LifecycleNoteRow & { market: string; name: string | null }>;
  },
) {
  if (kind === 'calendar') {
    return {
      kind,
      datesSource: 'CS_RECORDED' as const,
      billingCalendar: { state: 'unavailable' as const, reasonCode: 'NO_SIGNED_BILLING_PROJECTION_READ' },
      summary: i.overview.summary,
      columns: ['orgRef', 'name', 'market', 'ownerSub', 'health', 'kind', 'at', 'daysUntil', 'authority', 'source'],
      rows: i.overview.calendar,
    };
  }
  if (kind === 'trials') {
    const rows = i.overview.calendar.filter((c) => c.kind === 'TRIAL_END');
    return {
      kind,
      datesSource: 'CS_RECORDED' as const,
      trialConversion: {
        value: null,
        authority: 'UNAVAILABLE' as const,
        reasonCode: 'NO_STATUS_BREAKDOWN_IN_PLANS_OVERVIEW',
        limitation: LIFECYCLE_FIELD_CATALOGUE.find((c) => c.field === 'trialConversion')!.limitation,
      },
      summary: { expiringTrialsCs: rows.filter((r) => r.daysUntil >= 0).length, past: rows.filter((r) => r.daysUntil < 0).length },
      columns: ['orgRef', 'name', 'market', 'ownerSub', 'at', 'daysUntil', 'authority'],
      rows,
    };
  }
  if (kind === 'retention') {
    const rows = i.notes.filter((n) => n.kind === 'RETENTION_OFFER' || n.kind === 'EXPANSION_OPPORTUNITY');
    return {
      kind,
      authority: 'CS_RECORDED' as const,
      productApprovedOffers: {
        value: null,
        authority: 'UNAVAILABLE' as const,
        reasonCode: 'NO_PRODUCT_RETENTION_OFFER_API',
      },
      summary: {
        open: rows.filter((n) => n.status === 'OPEN' || n.status === 'APPROVED').length,
        approved: rows.filter((n) => n.status === 'APPROVED').length,
      },
      columns: ['id', 'orgRef', 'name', 'kind', 'status', 'reasonCode', 'title', 'offerExpiresAt', 'authority'],
      rows: rows.map((n) => ({ ...n, authority: 'CS_RECORDED' as const })),
    };
  }
  const rows = i.notes.filter(
    (n) => n.kind === 'CANCEL_REASON' || n.kind === 'CHURN_REASON' || n.kind === 'DOWNGRADE_REASON',
  );
  const byReason: Record<string, number> = {};
  for (const r of rows) {
    const k = r.reasonCode ?? 'OTHER';
    byReason[k] = (byReason[k] ?? 0) + 1;
  }
  return {
    kind,
    authority: 'CS_RECORDED' as const,
    productChurnEvents: {
      value: null,
      authority: 'UNAVAILABLE' as const,
      reasonCode: 'NO_SUBSCRIPTION_EVENT_PROJECTION',
      executiveMetricHook: 'subscription.churnedMrrMinor',
    },
    summary: { open: rows.filter((n) => n.status === 'OPEN').length, byReason },
    columns: ['id', 'orgRef', 'name', 'kind', 'status', 'reasonCode', 'title', 'authority'],
    rows: rows.map((n) => ({ ...n, authority: 'CS_RECORDED' as const })),
  };
}
