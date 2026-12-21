/**
 * CLOSE-017 / CLOSE-020 — schema validation + cross-vertical assembly for signed product partner reads.
 *
 * Pure (no Nest, no I/O, no clock reads). Products own their billing and workflow SoT; Marketplace only
 * validates what they return and assembles it. An unreachable / unconfigured / invalid product is
 * UNAVAILABLE — never a zero. Org-count × catalogue is never accepted as contracted MRR here.
 */
import type {
  BillingAuthority,
  BillingInterval,
  BillingRevenueKind,
  BillingSourceFreshness,
  BillingSubscriptionProjection,
  BillingSubscriptionStatus,
  BillingVertical,
} from './billing-read-contracts';

export const PARTNER_READ_KINDS = ['clinic', 'pharmacy', 'lab', 'dental', 'radiology'] as const;
export type PartnerReadKind = (typeof PARTNER_READ_KINDS)[number];

/** Verticals each product door may report. Nursing is a Clinic edition (served by the Clinic door). */
export const VERTICALS_OF_KIND: Record<PartnerReadKind, readonly BillingVertical[]> = {
  clinic: ['CLINIC', 'NURSING'],
  pharmacy: ['PHARMACY'],
  lab: ['LAB'],
  dental: ['DENTAL'],
  radiology: ['RADIOLOGY'],
};

export const BILLING_SUBSCRIPTIONS_PATH = '/marketplace/v1/billing-subscriptions';
export const ADOPTION_SIGNALS_PATH = '/marketplace/v1/adoption-signals';

export type PartnerReadFailure =
  | 'NOT_CONFIGURED'
  | 'CIRCUIT_OPEN'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'HTTP_5XX'
  | 'REJECTED_4XX'
  | 'INVALID_SCHEMA';

const STATUSES: readonly BillingSubscriptionStatus[] = [
  'ACTIVE', 'TRIALING', 'PAST_DUE', 'GRACE', 'READ_ONLY', 'CANCELLED', 'SUSPENDED', 'UNKNOWN', 'UNAVAILABLE',
];
const REVENUE_KINDS: readonly BillingRevenueKind[] = [
  'contracted_estimated', 'contracted_authoritative', 'recognized', 'cash', 'unavailable',
];
const AUTHORITIES: readonly BillingAuthority[] = ['authoritative', 'estimated', 'measured', 'unavailable'];
const FRESHNESS: readonly BillingSourceFreshness[] = ['request_time', 'cached_stale_ok', 'eventual', 'unknown', 'unavailable'];
const INTERVALS: readonly BillingInterval[] = ['MONTHLY', 'ANNUAL', 'UNKNOWN'];

/** Statuses that count as paying (Clinic PA-05 vocabulary shared by every product projection). */
export const PAID_STATUSES: readonly BillingSubscriptionStatus[] = ['ACTIVE', 'PAST_DUE', 'GRACE', 'READ_ONLY'];

/** Hard cap on a partner billing / adoption snapshot. Hitting the cap is incomplete coverage. */
export const BILLING_SNAPSHOT_MAX_ROWS = 20_000;
const MAX_ROWS = BILLING_SNAPSHOT_MAX_ROWS;
const MAX_MINOR = 1_000_000_000_000;

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const nullableStr = (v: unknown, max = 200): v is string | null => v === null || (typeof v === 'string' && v.length <= max);
const nullableIso = (v: unknown): v is string | null => v === null || (typeof v === 'string' && Number.isFinite(Date.parse(v)));
const nullableCurrency = (v: unknown): v is string | null => v === null || (typeof v === 'string' && /^[A-Z]{3}$/.test(v));
const nullableMinor = (v: unknown): v is number | null =>
  v === null || (typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= MAX_MINOR);
const oneOf = <T extends string>(v: unknown, allowed: readonly T[]): v is T => typeof v === 'string' && (allowed as readonly string[]).includes(v);

/** Optional discount / add-on lines: a malformed list is treated as not reported (null), never as an empty list. */
function validateLines(raw: unknown): { code: string; amountMinor: number | null; note: string }[] | null {
  if (!Array.isArray(raw) || raw.length > 20) return null;
  const out: { code: string; amountMinor: number | null; note: string }[] = [];
  for (const l of raw) {
    if (!isObj(l) || typeof l.code !== 'string' || l.code.length > 80 || !nullableMinor(l.amountMinor ?? null)) return null;
    out.push({ code: l.code, amountMinor: (l.amountMinor as number | null | undefined) ?? null, note: typeof l.note === 'string' ? l.note.slice(0, 200) : '' });
  }
  return out;
}

/** Validate one projection row; returns null when any field breaks the v1 contract. */
export function validateSubscriptionRow(
  raw: unknown,
  allowedVerticals: readonly BillingVertical[],
): BillingSubscriptionProjection | null {
  if (!isObj(raw)) return null;
  const r = raw;
  if (r.schema !== 'kiorly.billing-subscription-projection.v1') return null;
  if (!oneOf(r.vertical, allowedVerticals)) return null;
  if (!oneOf(r.subscriptionStatus, STATUSES)) return null;
  if (!oneOf(r.revenueKind, REVENUE_KINDS) || !oneOf(r.authority, AUTHORITIES)) return null;
  if (!oneOf(r.sourceFreshness, FRESHNESS) || !oneOf(r.billingInterval, INTERVALS)) return null;
  if (!nullableStr(r.canonicalOrgId) || !nullableStr(r.subscriptionId)) return null;
  if (typeof r.product !== 'string' || !nullableStr(r.country, 8) || !nullableCurrency(r.currency)) return null;
  if (!nullableStr(r.planVersion) || !nullableStr(r.contractualTerms) || !nullableMinor(r.contractedRecurringMinor)) return null;
  if (!nullableIso(r.effectiveAt) || !nullableIso(r.trialEndsAt) || !nullableIso(r.renewalAt)) return null;
  if (typeof r.asOf !== 'string' || !Number.isFinite(Date.parse(r.asOf))) return null;
  if (!nullableStr(r.reasonCode) || typeof r.limitation !== 'string') return null;
  // Authoritative contracted rows must carry a real amount + currency; anything else is not authoritative.
  if (r.revenueKind === 'contracted_authoritative' && (r.contractedRecurringMinor == null || r.currency == null)) return null;
  // Products must never label catalogue estimates as authoritative.
  if (r.revenueKind === 'contracted_estimated' && r.authority === 'authoritative') return null;
  const invoiceRefs = Array.isArray(r.invoiceRefs) ? r.invoiceRefs.filter((x): x is string => typeof x === 'string').slice(0, 10) : null;
  const ce = isObj(r.cancelExpandContract) ? r.cancelExpandContract : null;
  return {
    schema: 'kiorly.billing-subscription-projection.v1',
    canonicalOrgId: r.canonicalOrgId,
    subscriptionId: r.subscriptionId,
    subscriptionStatus: r.subscriptionStatus,
    product: r.product.slice(0, 80),
    vertical: r.vertical,
    country: r.country,
    currency: r.currency,
    planVersion: r.planVersion,
    contractualTerms: r.contractualTerms,
    contractedRecurringMinor: r.contractedRecurringMinor,
    billingInterval: r.billingInterval,
    effectiveAt: r.effectiveAt,
    trialEndsAt: r.trialEndsAt,
    renewalAt: r.renewalAt,
    discounts: validateLines(r.discounts),
    addOns: validateLines(r.addOns),
    invoiceRefs,
    cancelExpandContract: ce
      ? {
          cancelAtPeriodEnd: typeof ce.cancelAtPeriodEnd === 'boolean' ? ce.cancelAtPeriodEnd : null,
          expansionMinor: nullableMinor(ce.expansionMinor) ? ce.expansionMinor : null,
          contractionMinor: nullableMinor(ce.contractionMinor) ? ce.contractionMinor : null,
        }
      : null,
    revenueKind: r.revenueKind,
    authority: r.authority,
    sourceFreshness: r.sourceFreshness,
    reasonCode: r.reasonCode,
    limitation: r.limitation.slice(0, 500),
    asOf: r.asOf,
  };
}

export interface PartnerUnavailableSlot {
  vertical: BillingVertical;
  field: string;
  reasonCode: string;
  limitation: string;
  value: null;
}

/**
 * Completeness evidence taken from fields the partner billing door already returns
 * (or may return). A successful HTTP read is not completeness.
 *
 * Current Clinic / Dental / Radiology envelopes expose `asOf` and per-row
 * `sourceFreshness`. They do **not** declare pagination completion, snapshot
 * version, or history coverage — so NEVER_SUBSCRIBED cannot be proven today.
 */
export interface BillingSnapshotCompleteness {
  proven: boolean;
  sourceComplete: boolean | null;
  paginationComplete: boolean | null;
  historyCoverage: boolean | null;
  freshness: string | null;
  snapshotVersion: string | null;
  asOf: string;
  droppedRows: number;
  inboundRowCount: number;
  hitMaxRows: boolean;
  reasonCode: string;
}

export interface ValidatedBillingSnapshot {
  kind: PartnerReadKind;
  market: string;
  asOf: string;
  rows: BillingSubscriptionProjection[];
  droppedRows: number;
  /**
   * Optional additive history rows. Current Clinic / Dental / Radiology doors omit this.
   * Absence of a current row plus no history cannot prove NEVER_SUBSCRIBED.
   */
  history: BillingSubscriptionProjection[];
  historyDroppedRows: number;
  inboundRowCount: number;
  hitMaxRows: boolean;
  /** Product-declared unavailable slots (null-bound fields; never fabricated zeros). */
  unavailable: PartnerUnavailableSlot[];
  /** True when the product declares it has no SaaS billing SoR (nothing to sum — not a zero). */
  noBillingSor: boolean;
  /**
   * Completeness evidence. Optional so older in-process fixtures stay valid;
   * missing / unproven completeness must never map absence to NEVER_SUBSCRIBED.
   */
  completeness?: BillingSnapshotCompleteness;
}

function validateUnavailable(raw: unknown, allowed: readonly BillingVertical[]): PartnerUnavailableSlot[] {
  if (!Array.isArray(raw)) return [];
  const out: PartnerUnavailableSlot[] = [];
  for (const u of raw.slice(0, 500)) {
    if (!isObj(u) || !oneOf(u.vertical, allowed) || typeof u.field !== 'string' || typeof u.reasonCode !== 'string') continue;
    out.push({
      vertical: u.vertical,
      field: u.field.slice(0, 200),
      reasonCode: u.reasonCode.slice(0, 120),
      limitation: typeof u.limitation === 'string' ? u.limitation.slice(0, 500) : '',
      value: null,
    });
  }
  return out;
}

/**
 * Validate a product billing snapshot envelope. Envelope breakage → null (INVALID_SCHEMA).
 * Individual bad rows are dropped and counted so one malformed row cannot poison the vertical.
 */
export function validateBillingSnapshot(raw: unknown, kind: PartnerReadKind): ValidatedBillingSnapshot | null {
  if (!isObj(raw)) return null;
  if (typeof raw.schema !== 'string' || !/^kiorly\.[a-z]+-billing-read-snapshot\.v1$/.test(raw.schema)) return null;
  if (!Array.isArray(raw.subscriptions) || raw.subscriptions.length > MAX_ROWS) return null;
  if (typeof raw.asOf !== 'string' || !Number.isFinite(Date.parse(raw.asOf))) return null;
  if (typeof raw.market !== 'string') return null;
  const guards = isObj(raw.guards) ? raw.guards : null;
  if (!guards || guards.neverFabricateZeroForUnavailable !== true) return null;
  const allowed = VERTICALS_OF_KIND[kind];
  const rows: BillingSubscriptionProjection[] = [];
  let dropped = 0;
  for (const r of raw.subscriptions) {
    const v = validateSubscriptionRow(r, allowed);
    if (v) rows.push(v);
    else dropped += 1;
  }
  const unavailable = validateUnavailable(raw.unavailable, allowed);
  const noBillingSor = guards.noSaasBillingSor === true;
  const inboundRowCount = raw.subscriptions.length;
  const hitMaxRows = inboundRowCount >= MAX_ROWS;
  const historyRaw = Array.isArray(raw.history)
    ? raw.history
    : Array.isArray(raw.subscriptionHistory)
      ? raw.subscriptionHistory
      : Array.isArray(raw.historicalSubscriptions)
        ? raw.historicalSubscriptions
        : [];
  const history: BillingSubscriptionProjection[] = [];
  let historyDropped = 0;
  if (historyRaw.length > MAX_ROWS) {
    historyDropped = historyRaw.length;
  } else {
    for (const r of historyRaw) {
      const v = validateSubscriptionRow(r, allowed);
      if (v) history.push(v);
      else historyDropped += 1;
    }
  }
  const completeness = inspectBillingSnapshotCompleteness(raw, {
    asOf: raw.asOf,
    droppedRows: dropped,
    noBillingSor,
    rows,
    inboundRowCount,
    historyDroppedRows: historyDropped,
  });
  return {
    kind,
    market: raw.market.toUpperCase(),
    asOf: raw.asOf,
    rows,
    droppedRows: dropped,
    history,
    historyDroppedRows: historyDropped,
    inboundRowCount,
    hitMaxRows,
    unavailable,
    noBillingSor,
    completeness,
  };
}

const declaredTrue = (v: unknown): boolean =>
  v === true || v === 'true' || v === 'COMPLETE' || v === 'FULL' || v === 'complete' || v === 'HISTORY_INCLUDED';

function optionalBool(v: unknown): boolean | null {
  if (v === undefined || v === null) return null;
  if (declaredTrue(v) || v === false || v === 'false') return declaredTrue(v);
  return null;
}

function cursorPresent(v: unknown): boolean {
  return typeof v === 'string' ? v.trim().length > 0 : v != null && v !== false;
}

/**
 * Inspect existing envelope / pagination / freshness fields. Unknown keys are ignored.
 * Does not invent completeness when the door omits those fields.
 */
export function inspectBillingSnapshotCompleteness(
  raw: unknown,
  meta: {
    asOf: string;
    droppedRows: number;
    noBillingSor: boolean;
    rows: readonly BillingSubscriptionProjection[];
    inboundRowCount?: number;
    historyDroppedRows?: number;
    clientFreshness?: string | null;
  },
): BillingSnapshotCompleteness {
  const env = isObj(raw) ? raw : {};
  const pag = isObj(env.pagination) ? env.pagination : null;
  const snapshotVersion =
    typeof env.snapshotVersion === 'string' ? env.snapshotVersion.slice(0, 80)
      : typeof env.version === 'string' || typeof env.version === 'number' ? String(env.version).slice(0, 80)
        : null;

  const sourceFlag = optionalBool(env.complete ?? env.snapshotComplete ?? env.sourceComplete ?? env.completeness);
  let sourceComplete: boolean | null = sourceFlag;
  const inboundRowCount = meta.inboundRowCount ?? meta.rows.length + meta.droppedRows;
  const hitMaxRows = inboundRowCount >= MAX_ROWS;
  const historyDropped = meta.historyDroppedRows ?? 0;
  if (meta.droppedRows > 0 || historyDropped > 0 || meta.noBillingSor || hitMaxRows) sourceComplete = false;

  const next = env.nextCursor ?? env.cursor ?? pag?.nextCursor ?? pag?.cursor;
  const hasMore = env.hasMore ?? pag?.hasMore;
  const pagFlag = optionalBool(env.paginationComplete ?? pag?.complete ?? pag?.paginationComplete);
  let paginationComplete: boolean | null = pagFlag;
  if (hasMore === true || cursorPresent(next) || hitMaxRows) paginationComplete = false;
  else if (pagFlag === true && (next == null || next === '') && hasMore !== true) paginationComplete = true;

  const historyCoverage = optionalBool(
    env.historyIncluded ?? env.includesHistory ?? env.historyCoverage ?? env.historyComplete,
  );

  const rowFresh = meta.rows.map((r) => r.sourceFreshness);
  const envelopeFresh =
    typeof env.sourceFreshness === 'string' ? env.sourceFreshness
      : typeof env.freshness === 'string' ? env.freshness
        : null;
  const clientFresh = meta.clientFreshness ?? null;
  const freshness = clientFresh ?? envelopeFresh ?? (rowFresh[0] ?? null);

  const asOfMs = Date.parse(meta.asOf);
  const asOfOk = Number.isFinite(asOfMs);
  const clientFreshOk = clientFresh == null || clientFresh === 'request_time';
  const envelopeFreshOk = envelopeFresh == null || envelopeFresh === 'request_time';
  const rowsFreshOk = rowFresh.every((f) => f === 'request_time');
  const freshnessOk = asOfOk && clientFreshOk && envelopeFreshOk && (meta.rows.length === 0 || rowsFreshOk);

  let reasonCode = 'COMPLETENESS_UNPROVEN';
  if (meta.noBillingSor) reasonCode = 'NO_BILLING_SOR';
  else if (meta.droppedRows > 0 || historyDropped > 0) reasonCode = 'SNAPSHOT_ROWS_DROPPED';
  else if (hitMaxRows) reasonCode = 'SNAPSHOT_HIT_MAX_ROWS';
  else if (paginationComplete === false) reasonCode = 'PAGINATION_INCOMPLETE';
  else if (sourceComplete === false) reasonCode = 'SOURCE_INCOMPLETE';
  else if (historyCoverage === false) reasonCode = 'HISTORY_INCOMPLETE';
  else if (!freshnessOk) reasonCode = 'FRESHNESS_UNPROVEN';
  else if (sourceComplete !== true || paginationComplete !== true || historyCoverage !== true) {
    reasonCode = 'COMPLETENESS_FIELDS_ABSENT';
  }

  const proven =
    sourceComplete === true
    && paginationComplete === true
    && historyCoverage === true
    && freshnessOk
    && meta.droppedRows === 0
    && historyDropped === 0
    && !hitMaxRows
    && !meta.noBillingSor;

  if (proven) reasonCode = 'COMPLETENESS_PROVEN';

  return {
    proven,
    sourceComplete,
    paginationComplete,
    historyCoverage,
    freshness,
    snapshotVersion,
    asOf: meta.asOf,
    droppedRows: meta.droppedRows,
    inboundRowCount,
    hitMaxRows,
    reasonCode,
  };
}

/** Re-evaluate completeness after the partner client attaches request freshness. Envelope flags are preserved. */
export function withClientFreshness(
  snap: ValidatedBillingSnapshot,
  clientFreshness: string | null | undefined,
): ValidatedBillingSnapshot {
  const prev = snap.completeness ?? inspectBillingSnapshotCompleteness(snap, {
    asOf: snap.asOf,
    droppedRows: snap.droppedRows,
    noBillingSor: snap.noBillingSor,
    rows: snap.rows,
    inboundRowCount: snap.inboundRowCount,
    historyDroppedRows: snap.historyDroppedRows,
  });
  const clientFresh = clientFreshness ?? null;
  const asOfOk = Number.isFinite(Date.parse(snap.asOf));
  const clientFreshOk = clientFresh == null || clientFresh === 'request_time';
  const rowsFreshOk = snap.rows.every((r) => r.sourceFreshness === 'request_time');
  // Envelope / row freshness already judged at validate time. Client request_time
  // must not upgrade a door that reported eventual / stale / unknown freshness.
  const envelopeAlreadyUnproven = prev.reasonCode === 'FRESHNESS_UNPROVEN';
  const freshnessOk = asOfOk && clientFreshOk && (snap.rows.length === 0 || rowsFreshOk) && !envelopeAlreadyUnproven;
  const proven =
    prev.sourceComplete === true
    && prev.paginationComplete === true
    && prev.historyCoverage === true
    && freshnessOk
    && snap.droppedRows === 0
    && (snap.historyDroppedRows ?? 0) === 0
    && snap.hitMaxRows !== true
    && !snap.noBillingSor;
  let reasonCode = prev.reasonCode;
  if (!clientFreshOk) reasonCode = 'FRESHNESS_UNPROVEN';
  else if (proven) reasonCode = 'COMPLETENESS_PROVEN';
  else if (reasonCode === 'COMPLETENESS_PROVEN') reasonCode = 'COMPLETENESS_UNPROVEN';
  return {
    ...snap,
    completeness: {
      ...prev,
      proven,
      freshness: clientFresh ?? prev.freshness,
      reasonCode,
    },
  };
}

// ───────────── adoption signals (CLOSE-020) ─────────────

export const STANDALONE_WORKFLOW_KINDS = [
  'CLINIC_COMPLETED_VISIT',
  'NURSE_COMPLETED_VISIT',
  'PHARMACY_DISPENSE_OR_SALE',
  'LAB_RESULT_RELEASED',
  'RADIOLOGY_STUDY_COMPLETED',
  'DENTAL_VISIT_COMPLETED',
] as const;
export type StandaloneWorkflowKind = (typeof STANDALONE_WORKFLOW_KINDS)[number];

const KIND_OF_VERTICAL: Record<BillingVertical, StandaloneWorkflowKind> = {
  CLINIC: 'CLINIC_COMPLETED_VISIT',
  NURSING: 'NURSE_COMPLETED_VISIT',
  PHARMACY: 'PHARMACY_DISPENSE_OR_SALE',
  LAB: 'LAB_RESULT_RELEASED',
  RADIOLOGY: 'RADIOLOGY_STUDY_COMPLETED',
  DENTAL: 'DENTAL_VISIT_COMPLETED',
};

/** One org's privacy-preserving standalone workflow aggregate (counts + day-granular dates only). */
export interface AdoptionSignal {
  canonicalOrgId: string;
  localOrgId: string;
  vertical: BillingVertical;
  workflowKind: StandaloneWorkflowKind;
  /** YYYY-MM-DD (UTC) — day granularity so no single visit/order can be pinpointed. */
  firstWorkflowOn: string | null;
  lastWorkflowOn: string | null;
  workflowsInWindow: number;
  windowDays: number;
}

export interface ValidatedAdoptionSnapshot {
  kind: PartnerReadKind;
  market: string;
  asOf: string;
  windowDays: number;
  signals: AdoptionSignal[];
  droppedRows: number;
}

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const nullableDay = (v: unknown): v is string | null => v === null || (typeof v === 'string' && DAY_RE.test(v) && Number.isFinite(Date.parse(`${v}T00:00:00Z`)));
const ORG_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;

export function validateAdoptionSignal(raw: unknown, allowed: readonly BillingVertical[]): AdoptionSignal | null {
  if (!isObj(raw)) return null;
  if (raw.schema !== 'kiorly.adoption-signal.v1') return null;
  if (!oneOf(raw.vertical, allowed)) return null;
  if (raw.workflowKind !== KIND_OF_VERTICAL[raw.vertical]) return null;
  if (typeof raw.canonicalOrgId !== 'string' || !ORG_ID_RE.test(raw.canonicalOrgId)) return null;
  if (typeof raw.localOrgId !== 'string' || !ORG_ID_RE.test(raw.localOrgId)) return null;
  if (!nullableDay(raw.firstWorkflowOn) || !nullableDay(raw.lastWorkflowOn)) return null;
  const n = raw.workflowsInWindow;
  if (typeof n !== 'number' || !Number.isInteger(n) || n < 0 || n > 10_000_000) return null;
  const w = raw.windowDays;
  if (typeof w !== 'number' || !Number.isInteger(w) || w < 1 || w > 366) return null;
  // A count in the window without any first date is self-contradictory.
  if (n > 0 && !raw.firstWorkflowOn) return null;
  // Any extra key hints at identifiers leaking into the aggregate — refuse the row.
  const allowedKeys = new Set(['schema', 'canonicalOrgId', 'localOrgId', 'vertical', 'workflowKind', 'firstWorkflowOn', 'lastWorkflowOn', 'workflowsInWindow', 'windowDays']);
  if (Object.keys(raw).some((k) => !allowedKeys.has(k))) return null;
  return {
    canonicalOrgId: raw.canonicalOrgId,
    localOrgId: raw.localOrgId,
    vertical: raw.vertical,
    workflowKind: KIND_OF_VERTICAL[raw.vertical],
    firstWorkflowOn: raw.firstWorkflowOn,
    lastWorkflowOn: raw.lastWorkflowOn,
    workflowsInWindow: n,
    windowDays: w,
  };
}

export function validateAdoptionSnapshot(raw: unknown, kind: PartnerReadKind): ValidatedAdoptionSnapshot | null {
  if (!isObj(raw)) return null;
  if (raw.schema !== 'kiorly.adoption-signals-snapshot.v1') return null;
  if (!Array.isArray(raw.signals) || raw.signals.length > MAX_ROWS) return null;
  if (typeof raw.asOf !== 'string' || !Number.isFinite(Date.parse(raw.asOf))) return null;
  if (typeof raw.market !== 'string') return null;
  const w = raw.windowDays;
  if (typeof w !== 'number' || !Number.isInteger(w) || w < 1 || w > 366) return null;
  const guards = isObj(raw.guards) ? raw.guards : null;
  if (!guards || guards.aggregateCountsOnly !== true || guards.noPatientOrStaffIdentifiers !== true) return null;
  const allowed = VERTICALS_OF_KIND[kind];
  const signals: AdoptionSignal[] = [];
  let dropped = 0;
  for (const s of raw.signals) {
    const v = validateAdoptionSignal(s, allowed);
    if (v) signals.push(v);
    else dropped += 1;
  }
  return { kind, market: raw.market.toUpperCase(), asOf: raw.asOf, windowDays: w, signals, droppedRows: dropped };
}

/** Find an org's adoption signal by marketplace orgRef or canonical org id. */
export function pickAdoptionSignal(
  signals: readonly AdoptionSignal[],
  keys: { orgRef: string; canonicalOrgId?: string | null },
  verticalHint?: BillingVertical | null,
): AdoptionSignal | null {
  const want = new Set([keys.orgRef, keys.canonicalOrgId].filter((x): x is string => !!x));
  const hits = signals.filter((s) => want.has(s.canonicalOrgId) || want.has(s.localOrgId));
  if (!hits.length) return null;
  if (verticalHint) return hits.find((s) => s.vertical === verticalHint) ?? null;
  return hits[0]!;
}

/** Map an adoption signal onto OPS-02 ProductAdoptionFacts standalone fields. */
export function standaloneFactsFromSignal(s: AdoptionSignal | null): {
  firstStandaloneWorkflowAt: string | null;
  standaloneWorkflowsInWindow: number;
  standaloneWorkflowKind: StandaloneWorkflowKind | null;
} {
  if (!s) return { firstStandaloneWorkflowAt: null, standaloneWorkflowsInWindow: 0, standaloneWorkflowKind: null };
  return {
    firstStandaloneWorkflowAt: s.firstWorkflowOn ? `${s.firstWorkflowOn}T00:00:00.000Z` : null,
    standaloneWorkflowsInWindow: s.workflowsInWindow,
    standaloneWorkflowKind: s.workflowKind,
  };
}

/**
 * Scoped org access for partner rows. Empty id lists mean the caller's assignments are not org-restricted
 * (market scoping already happened upstream); otherwise only rows naming an assigned org / tenant pass.
 */
export function partnerRowInScope(scope: { organizationIds: readonly string[]; tenantIds: readonly string[] }) {
  const ids = new Set([...scope.organizationIds, ...scope.tenantIds]);
  return (row: { canonicalOrgId: string | null; localOrgId?: string | null }): boolean => {
    if (!ids.size) return true;
    return (!!row.canonicalOrgId && ids.has(row.canonicalOrgId)) || (!!row.localOrgId && ids.has(row.localOrgId));
  };
}

// ───────────── authoritative cross-vertical billing assembly (CLOSE-017 / CLOSE-018) ─────────────

export type VerticalBillingState = 'ok' | 'unavailable' | 'no_billing_sor';

export interface VerticalBillingSummary {
  vertical: BillingVertical;
  kind: PartnerReadKind;
  state: VerticalBillingState;
  reasonCode: string | null;
  freshness: BillingSourceFreshness;
  fetchedAt: string | null;
  /** Σ monthly-equivalent contracted recurring for paid statuses; per currency. Null when unavailable. */
  contractedMrrMinorByCurrency: Record<string, number> | null;
  /** Distinct PAYING organisations of this vertical (WS-C: not subscription rows, and a free plan is not paying). */
  paidCount: number | null;
  /** Distinct organisations on a free plan (authoritative amount zero): active, but never counted as paying. */
  freeCount?: number | null;
  /** Of the paid-status MRR above, the part that is PAST_DUE / GRACE / READ_ONLY (at risk). The remainder is ACTIVE. */
  atRiskMrrMinorByCurrency?: Record<string, number> | null;
  trialCount: number | null;
  cancelledCount: number | null;
  paidRowsMissingAmount: number | null;
  droppedRows: number;
}

export interface PartnerBillingResult {
  kind: PartnerReadKind;
  ok: boolean;
  snapshot: ValidatedBillingSnapshot | null;
  reasonCode: PartnerReadFailure | null;
  freshness: BillingSourceFreshness;
  fetchedAt: string | null;
}

export interface AuthoritativeBillingAssembly {
  schema: 'kiorly.authoritative-billing-assembly.v1';
  market: string;
  verticals: VerticalBillingSummary[];
  rows: BillingSubscriptionProjection[];
  totals: {
    state: 'ok' | 'unavailable';
    reasonCode: string | null;
    currency: string | null;
    contractedMrrMinor: number | null;
    contractedArrMinor: number | null;
    paidCount: number | null;
    trialCount: number | null;
    /** contractedMrr ÷ paidCount (half-up), null when either is unavailable or paidCount = 0. */
    arpcMinor: number | null;
    includedVerticals: BillingVertical[];
    excludedVerticals: Array<{ vertical: BillingVertical; reasonCode: string }>;
  };
  formulas: Record<string, string>;
  limitations: string[];
}

const ALL_VERTICALS: readonly BillingVertical[] = ['CLINIC', 'NURSING', 'PHARMACY', 'LAB', 'DENTAL', 'RADIOLOGY'];
const KIND_OF: Record<BillingVertical, PartnerReadKind> = {
  CLINIC: 'clinic', NURSING: 'clinic', PHARMACY: 'pharmacy', LAB: 'lab', DENTAL: 'dental', RADIOLOGY: 'radiology',
};

/** Distinct organisations with at least one paying row (paid status and a non-zero or unknown amount) in the given verticals. */
function distinctPayingOrgs(rows: readonly BillingSubscriptionProjection[], verticals: ReadonlySet<BillingVertical>): number {
  const orgs = new Set<string>();
  rows.forEach((r, i) => {
    if (!verticals.has(r.vertical) || !PAID_STATUSES.includes(r.subscriptionStatus)) return;
    if (r.revenueKind === 'contracted_authoritative' && r.contractedRecurringMinor === 0) return;
    orgs.add(r.canonicalOrgId ?? (r.subscriptionId ? `sub:${r.subscriptionId}` : `row:${i}`));
  });
  return orgs.size;
}

/**
 * Assemble authoritative contracted MRR / ARR / paid counts from validated product rows.
 * Total is `ok` only when every vertical that owns a billing SoR answered; partial coverage is
 * reported per vertical and the total stays UNAVAILABLE (never a partial sum dressed as total).
 */
export function assembleAuthoritativeBilling(input: {
  market: string;
  results: readonly PartnerBillingResult[];
  /** Optional row filter (scoped org access). */
  rowInScope?: (row: BillingSubscriptionProjection) => boolean;
}): AuthoritativeBillingAssembly {
  const market = input.market.toUpperCase();
  const byKind = new Map(input.results.map((r) => [r.kind, r]));
  const verticals: VerticalBillingSummary[] = [];
  const rows: BillingSubscriptionProjection[] = [];

  for (const vertical of ALL_VERTICALS) {
    const kind = KIND_OF[vertical];
    const res = byKind.get(kind);
    if (!res || !res.ok || !res.snapshot) {
      verticals.push({
        vertical, kind, state: 'unavailable', reasonCode: res?.reasonCode ?? 'NOT_CONFIGURED',
        freshness: 'unavailable', fetchedAt: null, contractedMrrMinorByCurrency: null,
        paidCount: null, trialCount: null, cancelledCount: null, paidRowsMissingAmount: null, droppedRows: 0,
      });
      continue;
    }
    const snap = res.snapshot;
    const mine = snap.rows.filter((r) => r.vertical === vertical && (!r.country || r.country.toUpperCase() === market));
    const scoped = input.rowInScope ? mine.filter(input.rowInScope) : mine;
    rows.push(...scoped);
    if (snap.noBillingSor) {
      verticals.push({
        vertical, kind, state: 'no_billing_sor',
        reasonCode: snap.unavailable.find((u) => u.vertical === vertical)?.reasonCode ?? 'NO_SAAS_BILLING_SOR',
        freshness: res.freshness, fetchedAt: res.fetchedAt, contractedMrrMinorByCurrency: null,
        paidCount: null, trialCount: null, cancelledCount: null, paidRowsMissingAmount: null, droppedRows: snap.droppedRows,
      });
      continue;
    }
    const byCurrency: Record<string, number> = {};
    const atRiskByCurrency: Record<string, number> = {};
    const payingOrgs = new Set<string>(); const freeOrgs = new Set<string>();
    const orgKeyOf = (r: BillingSubscriptionProjection, i: number): string => r.canonicalOrgId ?? (r.subscriptionId ? `sub:${r.subscriptionId}` : `row:${i}`);
    let trial = 0, cancelled = 0, missing = 0;
    scoped.forEach((r, i) => {
      if (r.subscriptionStatus === 'TRIALING') trial += 1;
      if (r.subscriptionStatus === 'CANCELLED') cancelled += 1;
      if (!PAID_STATUSES.includes(r.subscriptionStatus)) return;
      if (r.revenueKind !== 'contracted_authoritative' || r.contractedRecurringMinor == null || !r.currency) {
        payingOrgs.add(orgKeyOf(r, i)); // a paying customer whose amount is unknown stays counted, and makes the vertical's MRR unavailable below
        missing += 1;
        return;
      }
      // WS-C: an authoritative amount of zero is a free plan, active but not paying (it used to inflate "paying" and dilute ARPC).
      if (r.contractedRecurringMinor === 0) { freeOrgs.add(orgKeyOf(r, i)); return; }
      payingOrgs.add(orgKeyOf(r, i));
      byCurrency[r.currency] = (byCurrency[r.currency] ?? 0) + r.contractedRecurringMinor;
      if (r.subscriptionStatus !== 'ACTIVE') atRiskByCurrency[r.currency] = (atRiskByCurrency[r.currency] ?? 0) + r.contractedRecurringMinor;
    });
    const paid = payingOrgs.size;
    verticals.push({
      vertical, kind,
      // Paid rows without an authoritative amount make the vertical's MRR incomplete → unavailable, not under-counted.
      state: missing > 0 ? 'unavailable' : 'ok',
      reasonCode: missing > 0 ? 'PAID_SUBSCRIPTION_MISSING_AMOUNT' : snap.droppedRows > 0 ? 'ROWS_DROPPED_SCHEMA' : null,
      freshness: res.freshness, fetchedAt: res.fetchedAt,
      contractedMrrMinorByCurrency: missing > 0 ? null : byCurrency,
      paidCount: paid, freeCount: freeOrgs.size, atRiskMrrMinorByCurrency: missing > 0 ? null : atRiskByCurrency,
      trialCount: trial, cancelledCount: cancelled, paidRowsMissingAmount: missing,
      droppedRows: snap.droppedRows,
    });
  }

  const excluded = verticals
    .filter((v) => v.state !== 'ok')
    .map((v) => ({ vertical: v.vertical, reasonCode: v.reasonCode ?? 'UNAVAILABLE' }));
  const blocking = verticals.filter((v) => v.state === 'unavailable');
  const included = verticals.filter((v) => v.state === 'ok');
  const currencies = new Set(included.flatMap((v) => Object.keys(v.contractedMrrMinorByCurrency ?? {})));

  let totals: AuthoritativeBillingAssembly['totals'];
  if (blocking.length) {
    totals = {
      state: 'unavailable', reasonCode: 'PARTNER_BILLING_READ_INCOMPLETE', currency: null,
      contractedMrrMinor: null, contractedArrMinor: null, paidCount: null, trialCount: null, arpcMinor: null,
      includedVerticals: included.map((v) => v.vertical), excludedVerticals: excluded,
    };
  } else if (currencies.size > 1) {
    totals = {
      state: 'unavailable', reasonCode: 'MIXED_CURRENCY', currency: null,
      contractedMrrMinor: null, contractedArrMinor: null,
      paidCount: distinctPayingOrgs(rows, new Set(included.map((v) => v.vertical))),
      trialCount: included.reduce((s, v) => s + (v.trialCount ?? 0), 0),
      arpcMinor: null,
      includedVerticals: included.map((v) => v.vertical), excludedVerticals: excluded,
    };
  } else {
    const currency = [...currencies][0] ?? null;
    const mrr = included.reduce((s, v) => s + (currency ? (v.contractedMrrMinorByCurrency?.[currency] ?? 0) : 0), 0);
    // WS-C: one customer with subscriptions in two verticals is ONE paying organisation (the per-vertical counts used to be added together).
    const paid = distinctPayingOrgs(rows, new Set(included.map((v) => v.vertical)));
    totals = {
      state: 'ok', reasonCode: null, currency,
      contractedMrrMinor: mrr, contractedArrMinor: mrr * 12,
      paidCount: paid,
      trialCount: included.reduce((s, v) => s + (v.trialCount ?? 0), 0),
      arpcMinor: paid > 0 ? Math.floor(mrr / paid + 0.5) : null,
      includedVerticals: included.map((v) => v.vertical), excludedVerticals: excluded,
    };
  }

  return {
    schema: 'kiorly.authoritative-billing-assembly.v1',
    market,
    verticals,
    rows,
    totals,
    formulas: {
      contractedMrrMinor:
        'Σ monthlyEquivalent(product subscription × bound plan price) over ACTIVE|PAST_DUE|GRACE|READ_ONLY rows, per vertical, from signed product billing-projection reads',
      contractedArrMinor: '12 × contractedMrrMinor',
      paidCount: 'count(rows with status ACTIVE|PAST_DUE|GRACE|READ_ONLY)',
      trialCount: 'count(rows with status TRIALING) — excluded from MRR',
      arpcMinor: 'contractedMrrMinor ÷ paidCount (half-up); null when paidCount = 0',
    },
    limitations: [
      'Total is reported only when every vertical with a product billing SoR answered; otherwise UNAVAILABLE (PARTNER_BILLING_READ_INCOMPLETE).',
      'Verticals without a SaaS billing SoR (no_billing_sor) are excluded — not counted as zero revenue.',
      'Contracted recurring, not cash collected and not GAAP recognized revenue; discounts/add-ons are not projected yet.',
      'Never derived from organisation count × catalogue price.',
    ],
  };
}
