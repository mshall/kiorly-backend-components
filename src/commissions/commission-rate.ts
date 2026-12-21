/**
 * COM-2 commission RATES: pure domain (no I/O), deterministic and unit-tested.
 *
 * Founder decision (binding): the fee / commission rate is set by default PER ORGANISATION TYPE (product: clinic, pharmacy, lab) and the super admin may override it for one organisation.
 * Both are money-affecting, so both are maker-checker, append-only and effective-dated. NO numeric rate is shipped: an unset default means NO CHARGE and a visible "rate not set" state
 * (never invent prices / fees; the numbers are a founder / finance decision, LG-COM-4).
 *
 * Resolution at an instant: the newest ACTIVE row of the organisation whose effectiveFrom <= at decides. An override row sets the organisation's own rate; an INHERIT row ends the override and the
 * organisation follows the product default again. With no organisation row the product default applies; with no default the state is NOT_SET.
 */
import { COLLECTION_MODES, type CollectionMode } from './commission-collect';
import { dunningBounds } from './commission-bounds';
import { commissionAmountMinor, effectiveCommissionRate, type CommissionRateHistoryRow, type CommissionRateSpec } from '@kiorly/contracts';

export const RATE_PRODUCTS = ['CLINIC', 'PHARMACY', 'LAB'] as const;
export type RateProduct = (typeof RATE_PRODUCTS)[number];
export const FEE_TYPES = ['PERCENT', 'FLAT'] as const;
export type FeeType = (typeof FEE_TYPES)[number];
export const RATE_SCOPES = ['DEFAULT', 'ORG'] as const;
export type RateScope = (typeof RATE_SCOPES)[number];
export const RATE_KINDS = ['RATE', 'INHERIT'] as const;
export type RateKind = (typeof RATE_KINDS)[number];

export interface RateSpec {
  feeType: FeeType;
  /** PERCENT only: basis points of the fee basis (1 bp = 0.01%), 0..10000. */
  percentBps: number | null;
  /** FLAT only: a fixed amount per charge in minor units. */
  flatMinor: number | null;
  /** Floor and cap of the computed commission per charge in minor units; null = none. */
  minMinor: number | null;
  maxMinor: number | null;
  /** Collection mode for the organisation; null = follow the collection settings (COM-1). */
  mode: CollectionMode | null;
  /**
   * COM-3 (all optional, null = not set here, the collection settings of the market / organisation (COM-1) answer; NO value is shipped):
   * currency the commission is charged in; rounding of a percent charge (null = HALF_UP, what always shipped); the collection timeline (grace, dunning retries, invoice due, reminders);
   * the dispute window; the minimum total to collect in a period; whether a provider saved-method (token) charge is permitted for the organisation.
   */
  currency: string | null;
  rounding: Rounding | null;
  minCollectMinor: number | null;
  graceDays: number | null;
  retryDays: number[] | null;
  invoiceDueDays: number | null;
  /** Reminder cadence of the collection timeline: whole days relative to the invoice due date (negative = before), ascending, at most 8. */
  reminderDays: number[] | null;
  disputeWindowDays: number | null;
  savedMethodChargeAllowed: boolean | null;
  /** LG-COM-20: per tender kind treatment (additive, optional; absent = every tender follows the base values above). */
  tenders?: TenderTreatments;
}
/**
 * LG-COM-20 addendum (founder, 27 Nov 2026): the treatment can differ per KIND of tender (ONLINE, CASH, CASH_TRANSFER). `tenders` is an additive optional key of the policy spec (stored with the same
 * maker-checker, effective-dated, append-only row; contracts 1.13.0 is unchanged and ignores it). A tender with no entry (or no field in its entry) INHERITS the policy's base value, so nothing changes
 * until an operator sets it. No number is shipped: the seeded defaults carry no `tenders`, which keeps CASH_TRANSFER equal to the base rate (the same as CASH); it is editable in Ops.
 * An entry may set: the rate (feeType with percentBps or flatMinor), minMinor, maxMinor (null = no floor / no cap for this tender), mode and graceDays. Each field left out inherits.
 */
export const TENDER_KINDS = ['ONLINE', 'CASH', 'CASH_TRANSFER'] as const;
export type TenderKind = (typeof TENDER_KINDS)[number];
export interface TenderTreatment { feeType?: FeeType; percentBps?: number | null; flatMinor?: number | null; minMinor?: number | null; maxMinor?: number | null; mode?: CollectionMode | null; graceDays?: number | null }
export type TenderTreatments = Partial<Record<TenderKind, TenderTreatment>>;
const TREATMENT_KEYS = ['feeType', 'percentBps', 'flatMinor', 'minMinor', 'maxMinor', 'mode', 'graceDays'];

export const ROUNDINGS = ['HALF_UP', 'DOWN', 'UP'] as const;
export type Rounding = (typeof ROUNDINGS)[number];

const KEYS: (keyof RateSpec)[] = ['feeType', 'percentBps', 'flatMinor', 'minMinor', 'maxMinor', 'mode', 'currency', 'rounding', 'minCollectMinor', 'graceDays', 'retryDays', 'invoiceDueDays', 'reminderDays', 'disputeWindowDays', 'savedMethodChargeAllowed', 'tenders'];
const dayList = (v: unknown, min: number, max: number, maxLen: number): v is number[] => Array.isArray(v) && v.length <= maxLen && v.every((n, i, a) => isInt(n, min, max) && (i === 0 || n > (a[i - 1] as number)));
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const MAX_MINOR = 100_000_000;

/** Problems with a submitted spec (field names and reasons only). Empty = valid. */
export function rateProblems(raw: unknown): string[] {
  const out: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['spec must be an object'];
  const o = raw as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!(KEYS as string[]).includes(k)) out.push(`unknown field ${k}`);
  if (!FEE_TYPES.includes(o.feeType as FeeType)) { out.push('feeType must be PERCENT or FLAT'); return out; }
  if (o.feeType === 'PERCENT') {
    if (!isInt(o.percentBps, 0, 10_000)) out.push('percentBps must be an integer 0..10000');
    if (o.flatMinor != null) out.push('flatMinor is not allowed for PERCENT');
  } else {
    if (!isInt(o.flatMinor, 0, MAX_MINOR)) out.push('flatMinor must be a non-negative integer (minor units)');
    if (o.percentBps != null) out.push('percentBps is not allowed for FLAT');
  }
  for (const k of ['minMinor', 'maxMinor'] as const) if (o[k] != null && !isInt(o[k], 0, MAX_MINOR)) out.push(`${k} must be a non-negative integer (minor units)`);
  if (isInt(o.minMinor, 0, MAX_MINOR) && isInt(o.maxMinor, 0, MAX_MINOR) && o.minMinor > o.maxMinor) out.push('minMinor must not exceed maxMinor');
  if (o.mode != null && !COLLECTION_MODES.includes(o.mode as CollectionMode)) out.push('mode is not a collection mode');
  if (o.currency != null && !(typeof o.currency === 'string' && /^[A-Z]{3}$/.test(o.currency))) out.push('currency must be a 3-letter ISO 4217 code in capitals');
  if (o.rounding != null && !ROUNDINGS.includes(o.rounding as Rounding)) out.push('rounding must be HALF_UP, DOWN or UP');
  if (o.minCollectMinor != null && !isInt(o.minCollectMinor, 0, MAX_MINOR)) out.push('minCollectMinor must be a non-negative integer (minor units)');
  const b = dunningBounds();
  if (o.graceDays != null && !isInt(o.graceDays, 0, b.graceDaysMax)) out.push(`graceDays must be an integer 0..${b.graceDaysMax}`);
  if (o.invoiceDueDays != null && !isInt(o.invoiceDueDays, 1, b.invoiceDueDaysMax)) out.push(`invoiceDueDays must be an integer 1..${b.invoiceDueDaysMax}`);
  if (o.disputeWindowDays != null && !isInt(o.disputeWindowDays, 0, 365)) out.push('disputeWindowDays must be an integer 0..365');
  if (o.retryDays != null && !dayList(o.retryDays, 1, b.retryDayMax, b.retryMaxCount)) out.push(`retryDays must be ascending whole days 1..${b.retryDayMax}, at most ${b.retryMaxCount}`);
  if (o.reminderDays != null && !dayList(o.reminderDays, -30, 90, 8)) out.push('reminderDays must be ascending whole days -30..90, at most 8');
  if (o.savedMethodChargeAllowed != null && typeof o.savedMethodChargeAllowed !== 'boolean') out.push('savedMethodChargeAllowed must be true or false');
  if (o.tenders != null) out.push(...tenderProblems(o.tenders));
  return out;
}

/** Problems with the per-tender treatments (LG-COM-20); empty = valid. An entry validates like the base: a rate is a feeType with its own amount, a floor may not exceed a cap. */
export function tenderProblems(raw: unknown): string[] {
  const out: string[] = [];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return ['tenders must be an object'];
  const g = raw as Record<string, unknown>;
  for (const [kind, v] of Object.entries(g)) {
    const at = `tenders.${kind}`;
    if (!(TENDER_KINDS as readonly string[]).includes(kind)) { out.push(`unknown tender kind ${kind}`); continue; }
    if (v == null) continue;
    if (typeof v !== 'object' || Array.isArray(v)) { out.push(`${at} must be an object`); continue; }
    const o = v as Record<string, unknown>;
    for (const k of Object.keys(o)) if (!TREATMENT_KEYS.includes(k)) out.push(`${at}: unknown field ${k}`);
    if (o.feeType != null) {
      if (!FEE_TYPES.includes(o.feeType as FeeType)) out.push(`${at}.feeType must be PERCENT or FLAT`);
      else if (o.feeType === 'PERCENT') { if (!isInt(o.percentBps, 0, 10_000)) out.push(`${at}.percentBps must be an integer 0..10000`); if (o.flatMinor != null) out.push(`${at}.flatMinor is not allowed for PERCENT`); }
      else { if (!isInt(o.flatMinor, 0, MAX_MINOR)) out.push(`${at}.flatMinor must be a non-negative integer (minor units)`); if (o.percentBps != null) out.push(`${at}.percentBps is not allowed for FLAT`); }
    } else if (o.percentBps != null || o.flatMinor != null) out.push(`${at}: a rate needs its feeType`);
    for (const k of ['minMinor', 'maxMinor'] as const) if (o[k] != null && !isInt(o[k], 0, MAX_MINOR)) out.push(`${at}.${k} must be a non-negative integer (minor units)`);
    if (isInt(o.minMinor, 0, MAX_MINOR) && isInt(o.maxMinor, 0, MAX_MINOR) && o.minMinor > o.maxMinor) out.push(`${at}.minMinor must not exceed maxMinor`);
    if (o.mode != null && !COLLECTION_MODES.includes(o.mode as CollectionMode)) out.push(`${at}.mode is not a collection mode`);
    if (o.graceDays != null && !isInt(o.graceDays, 0, dunningBounds().graceDaysMax)) out.push(`${at}.graceDays must be an integer 0..${dunningBounds().graceDaysMax}`);
  }
  return out;
}

/** Strict parse of a VALID spec (call rateProblems first); unknown keys are dropped. */
export function parseRate(raw: unknown): RateSpec {
  const o = (raw ?? {}) as Record<string, unknown>;
  const n = (v: unknown) => (typeof v === 'number' && Number.isInteger(v) ? v : null);
  const days = (v: unknown, min: number, max: number, len: number) => (dayList(v, min, max, len) ? [...(v as number[])] : null);
  const b = dunningBounds();
  return {
    feeType: o.feeType as FeeType, percentBps: o.feeType === 'PERCENT' ? n(o.percentBps) : null, flatMinor: o.feeType === 'FLAT' ? n(o.flatMinor) : null, minMinor: n(o.minMinor), maxMinor: n(o.maxMinor),
    mode: COLLECTION_MODES.includes(o.mode as CollectionMode) ? (o.mode as CollectionMode) : null,
    currency: typeof o.currency === 'string' && /^[A-Z]{3}$/.test(o.currency) ? o.currency : null, rounding: ROUNDINGS.includes(o.rounding as Rounding) ? (o.rounding as Rounding) : null,
    minCollectMinor: n(o.minCollectMinor), graceDays: n(o.graceDays), retryDays: days(o.retryDays, 1, b.retryDayMax, b.retryMaxCount), invoiceDueDays: n(o.invoiceDueDays), reminderDays: days(o.reminderDays, -30, 90, 8),
    disputeWindowDays: n(o.disputeWindowDays), savedMethodChargeAllowed: typeof o.savedMethodChargeAllowed === 'boolean' ? o.savedMethodChargeAllowed : null,
    ...(parseTenders(o.tenders) ? { tenders: parseTenders(o.tenders)! } : {}),
  };
}

/** Strict parse of VALID treatments: only the fields that were set stay (a field left out inherits); an empty entry is dropped; undefined when nothing is set. */
export function parseTenders(raw: unknown): TenderTreatments | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: TenderTreatments = {};
  for (const kind of TENDER_KINDS) {
    const v = (raw as Record<string, unknown>)[kind];
    if (!v || typeof v !== 'object' || Array.isArray(v)) continue;
    const o = v as Record<string, unknown>; const t: TenderTreatment = {};
    if (FEE_TYPES.includes(o.feeType as FeeType)) { t.feeType = o.feeType as FeeType; if (o.feeType === 'PERCENT') t.percentBps = typeof o.percentBps === 'number' ? o.percentBps : 0; else t.flatMinor = typeof o.flatMinor === 'number' ? o.flatMinor : 0; }
    for (const k of ['minMinor', 'maxMinor', 'graceDays'] as const) if (k in o && (o[k] === null || typeof o[k] === 'number')) t[k] = o[k] as number | null;
    if ('mode' in o && (o.mode === null || COLLECTION_MODES.includes(o.mode as CollectionMode))) t.mode = o.mode as CollectionMode | null;
    if (Object.keys(t).length) out[kind] = t;
  }
  return Object.keys(out).length ? out : undefined;
}

/** Which treatment a claim falls under: the kind of its tender. CASH with kind CASH_TRANSFER is CASH_TRANSFER, any other CASH (also an older client) is CASH; a tender not reported has no kind and takes the base. */
export const tenderKindOf = (c: { tender?: string | null; tenderMethod?: string | null }): TenderKind | null => (c.tender === 'ONLINE' ? 'ONLINE' : c.tender === 'CASH' ? (c.tenderMethod === 'CASH_TRANSFER' ? 'CASH_TRANSFER' : 'CASH') : null);

/** The spec that prices one tender kind: the base spec with the fields that kind sets replacing the base ones; every field it leaves out inherits. No kind, or no entry, is the base spec itself. The result carries no `tenders`. */
export function specForTender(spec: RateSpec, kind: TenderKind | null): RateSpec & { treatment: 'BASE' | 'TENDER' } {
  const { tenders, ...base } = spec;
  const t = kind ? tenders?.[kind] : undefined;
  if (!t) return { ...base, treatment: 'BASE' };
  const r: RateSpec = { ...base };
  if (t.feeType) { r.feeType = t.feeType; r.percentBps = t.feeType === 'PERCENT' ? (t.percentBps ?? 0) : null; r.flatMinor = t.feeType === 'FLAT' ? (t.flatMinor ?? 0) : null; }
  if ('minMinor' in t) r.minMinor = t.minMinor ?? null;
  if ('maxMinor' in t) r.maxMinor = t.maxMinor ?? null;
  if ('mode' in t) r.mode = t.mode ?? null;
  if ('graceDays' in t) r.graceDays = t.graceDays ?? null;
  return { ...r, treatment: 'TENDER' };
}

/** Commission for one charge in minor units: percent of the fee basis (rounded per `rounding`, half up when unset: what always shipped) or the flat amount, then the floor and the cap. */
export function computeCommissionMinor(basisMinor: number, spec: RateSpec): number {
  if (spec.feeType === 'PERCENT' && (spec.rounding === 'DOWN' || spec.rounding === 'UP')) {
    // The contracts reference (`commissionAmountMinor`) is half-up only; DOWN and UP (COM-3, optional) are Kiorly-side and stay here.
    const exact = basisMinor * (spec.percentBps ?? 0);
    let v = spec.rounding === 'DOWN' ? Math.floor(exact / 10_000) : Math.ceil(exact / 10_000);
    if (spec.minMinor != null) v = Math.max(v, spec.minMinor);
    if (spec.maxMinor != null) v = Math.min(v, spec.maxMinor);
    return v;
  }
  return commissionAmountMinor(basisMinor, spec);
}

export interface RateRowLite { id: string; scope: RateScope; kind: RateKind; version: number; status: string; spec: unknown; effectiveFrom: Date; reason: string | null }
export type RateSource = 'OVERRIDE' | 'DEFAULT';
export interface EffectiveRate {
  state: 'SET' | 'NOT_SET';
  source: RateSource | null;
  policyId: string | null;
  version: number | null;
  effectiveFrom: Date | null;
  reason: string | null;
  spec: RateSpec | null;
}
export const NOT_SET: EffectiveRate = { state: 'NOT_SET', source: null, policyId: null, version: null, effectiveFrom: null, reason: null, spec: null };

/**
 * Resolution at an instant is the shared reference of @kiorly/contracts 1.13.0 (`effectiveCommissionRate`: newest row in force of the organisation decides, RATE = override, INHERIT = back to the default;
 * newest start wins, ties take the higher version). Only ACTIVE rows count (pending and rejected proposals are dropped before the call); the DB row keeps its id and a default's reason is reported as stored.
 */
export function resolveRate(defaults: readonly RateRowLite[], orgRows: readonly RateRowLite[], at: Date): EffectiveRate {
  const active = (rows: readonly RateRowLite[], scope: RateScope) => rows.filter((r) => r.status === 'ACTIVE').map((row) => ({ row, h: { version: row.version, scope, kind: row.kind, effectiveFrom: row.effectiveFrom.toISOString(), reason: row.reason, spec: (row.spec ?? {}) as CommissionRateSpec } satisfies CommissionRateHistoryRow }));
  const all = [...active(orgRows, 'ORG'), ...active(defaults, 'DEFAULT')];
  const e = effectiveCommissionRate(all.map((x) => x.h), at);
  if (e.state !== 'SET' || !e.source) return NOT_SET;
  const scope: RateScope = e.source === 'OVERRIDE' ? 'ORG' : 'DEFAULT';
  const hit = all.find((x) => x.h.scope === scope && x.h.kind === 'RATE' && x.h.version === e.version && x.h.effectiveFrom === e.effectiveFrom)!.row;
  return { state: 'SET', source: e.source, policyId: hit.id, version: hit.version, effectiveFrom: hit.effectiveFrom, reason: hit.reason, spec: parseRate(hit.spec) };
}

/** What a charge would be under an effective rate; null while the rate is not set (no charge). */
export function expectedCommissionMinor(basisMinor: number, rate: EffectiveRate): number | null {
  return rate.state === 'SET' && rate.spec ? computeCommissionMinor(basisMinor, rate.spec) : null;
}

/** A proposal may not rewrite the past: never earlier than one minute ago (clock skew); an approval after that moment moves the start to the approval time. */
export const SKEW_MS = 60_000;
export const effectiveFromProblem = (requested: Date, now: Date): string | null =>
  Number.isNaN(requested.getTime()) ? 'effectiveFrom is not a date' : requested.getTime() < now.getTime() - SKEW_MS ? 'effectiveFrom must not be in the past' : null;
export const effectiveFromAtApproval = (requested: Date, decidedAt: Date): Date => (requested.getTime() < decidedAt.getTime() ? decidedAt : requested);

/** The part of an effective rate an order keeps (pharmacy order, lab booking): never rewritten afterwards. */
export interface RateSnapshot { source: RateSource; policyId: string | null; version: number | null; effectiveFrom: string | null; spec: RateSpec }
export const snapshotOf = (r: EffectiveRate): RateSnapshot | null => (r.state === 'SET' && r.spec && r.source ? { source: r.source, policyId: r.policyId, version: r.version, effectiveFrom: r.effectiveFrom ? r.effectiveFrom.toISOString() : null, spec: r.spec } : null);

/**
 * Kiorly's fee on a pharmacy order or lab booking at release (the marketplace take, netted from the payout: no collection run).
 * The snapshot taken at creation decides (percent or flat, floor and cap); without one the legacy take rate applies (0 while unset: nothing is invented).
 */
export function orderFeeMinor(goodsMinor: number, snapshot: unknown, legacyBps: number): number {
  const s = snapshot as { spec?: RateSpec } | null;
  if (s && s.spec && rateProblems(s.spec).length === 0) return computeCommissionMinor(goodsMinor, parseRate(s.spec));
  return Math.round((goodsMinor * legacyBps) / 10000);
}

/** The part of a commission claim the rate reconciliation needs. */
export interface RateCheckClaim { id: string; orgRef: string; amountMinor: number; chargeStatus: string; feeBasisMinor: number | null; rateSnapshot: unknown }

/**
 * Reconciliation finding "claim differs from the rate" (CLAIM_NE_RATE): the claim keeps the resolved CommissionRatePolicy it was reported under (default or override, version, spec).
 * What that policy yields on the claim's own fee basis must equal what the Clinic charged. Recomputed from the stored spec (not the stored `expectedMinor`, which is only the fallback),
 * so a damaged snapshot cannot hide a difference. Not a finding: reversed or waived claims, claims reported while no rate was set (no snapshot), claims without a fee basis (nothing to recompute).
 */
export function claimRateFinding(c: RateCheckClaim): import('./commission-collect').Finding | null {
  if (c.chargeStatus === 'REVERSED' || c.chargeStatus === 'WAIVED') return null;
  const snap = c.rateSnapshot as { spec?: unknown; expectedMinor?: unknown; version?: number | null; source?: string } | null;
  if (!snap || typeof snap !== 'object') return null;
  let expected: number | null = null;
  if (c.feeBasisMinor != null && snap.spec && rateProblems(snap.spec).length === 0) expected = computeCommissionMinor(c.feeBasisMinor, parseRate(snap.spec));
  else if (typeof snap.expectedMinor === 'number') expected = snap.expectedMinor;
  if (expected === null || expected === c.amountMinor) return null;
  return { code: 'CLAIM_NE_RATE', orgRef: c.orgRef, ref: c.id, expectedMinor: expected, actualMinor: c.amountMinor, message: `charged amount differs from the commission rate that applied (${snap.source ?? 'rate'} v${snap.version ?? '?'})` };
}
export const reconcileClaimRates = (claims: readonly RateCheckClaim[]) => claims.map(claimRateFinding).filter((f): f is NonNullable<typeof f> => f !== null);
