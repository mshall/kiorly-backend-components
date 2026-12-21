/**
 * Control Center commercial simulation (Wave 2 / Workstream D).
 *
 * Pure, read-only math. Reuses COM-2 `computeCommissionMinor` and marketplace
 * `mxAmountMinor` — never writes prices, commissions, subscriptions, or ledgers.
 * Marketplace take is derived from booking/order volume × ATV × policy, never from SaaS MRR.
 */
import {
  computeCommissionMinor,
  mxAmountMinor,
  parseRate,
  type RateSpec,
} from '../commissions/commission-math-public';

export const SIM_MODE = 'SIMULATED' as const;

const MAX_MINOR = 100_000_000_000;
const MAX_BPS = 10_000;
const MAX_COUNT = 10_000_000;
const MAX_TRIAL_DAYS = 366;

function asInt(v: unknown, min: number, max: number, fallback = 0): number {
  const n = typeof v === 'number' ? v : Number(v);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function asCurrency(v: unknown, fallback = 'EGP'): string {
  const s = typeof v === 'string' ? v.trim().toUpperCase() : '';
  return /^[A-Z]{3}$/.test(s) ? s : fallback;
}

function moneyMulDiv(a: number, b: number, div: number): number {
  if (a <= 0 || b <= 0 || div <= 0) return 0;
  // Integer path: avoid float drift on money × bps.
  return Math.floor((a * b) / div + 0.5);
}

export interface SaasSimInput {
  currency?: string;
  /** Base plan price in minor units for the chosen interval. */
  planPriceMinor?: number;
  interval?: 'MONTHLY' | 'ANNUAL';
  includedSeats?: number;
  seatCount?: number;
  extraSeatPriceMinor?: number;
  /** Sum of add-on prices per billing period (minor units). */
  addonPriceMinor?: number;
  /** Trial length; recognized MRR prorates unpaid trial days in a 30-day month. */
  trialDays?: number;
  tenantCount?: number;
  /** Optional baseline MRR for delta (legacy / compare). */
  currentMrrMinor?: number;
}

export interface MarketplaceSimInput {
  currency?: string;
  bookingsPerMonth?: number;
  ordersPerMonth?: number;
  /** Average ticket value (eligible service amount after discounts), minor units. */
  averageTicketMinor?: number;
  /** COM-2 style policy: PERCENT or FLAT with optional min/max. */
  feeType?: 'PERCENT' | 'FLAT';
  percentBps?: number;
  flatMinor?: number;
  minMinor?: number | null;
  maxMinor?: number | null;
  /**
   * Optional marketplace-rule engine (percent + cap) instead of COM-2 policy.
   * When set, uses `mxAmountMinor` and ignores feeType/flat/min.
   */
  marketplacePercentBps?: number | null;
  marketplaceCapMinor?: number | null;
  /** Share of volume cancelled / no-show → 0 commission (bps of volume). */
  cancellationRateBps?: number;
  /** Share of completed GMV refunded → proportional commission reverse (bps). */
  refundRateBps?: number;
}

export interface CommercialSimInput {
  currency?: string;
  saas?: SaasSimInput;
  marketplace?: MarketplaceSimInput;
  /** Legacy flat fields (P2 shell) — mapped into saas / marketplace when nested blocks absent. */
  currentMrrMinor?: number;
  proposedMrrMinor?: number;
  commissionBps?: number;
  bookingsPerMonth?: number;
}

export interface SaasSimResult {
  currency: string;
  interval: 'MONTHLY' | 'ANNUAL';
  planPriceMinor: number;
  seatOverageMinor: number;
  addonPriceMinor: number;
  perTenantPeriodMinor: number;
  tenantCount: number;
  /** Full MRR before trial recognition (monthly equivalent). */
  grossMrrMinor: number;
  trialDays: number;
  /** MRR recognized after trial proration (30-day month). */
  recognizedMrrMinor: number;
  currentMrrMinor: number;
  deltaMrrMinor: number;
  assumptions: string[];
}

export interface MarketplaceSimResult {
  currency: string;
  volumeCount: number;
  completedCount: number;
  averageTicketMinor: number;
  grossGmvMinor: number;
  completedGmvMinor: number;
  commissionEngine: 'COM2_RATE' | 'MARKETPLACE_RULE';
  commissionPerCompletedMinor: number;
  accruedCommissionMinor: number;
  refundReverseMinor: number;
  netCommissionMinor: number;
  assumptions: string[];
}

export interface EcosystemSimResult {
  currency: string;
  saasRecognizedMrrMinor: number;
  marketplaceCompletedGmvMinor: number;
  marketplaceNetCommissionMinor: number;
  /** Platform take = SaaS recognized MRR + marketplace net commission (not GMV). */
  combinedPlatformTakeMinor: number;
  assumptions: string[];
}

export interface CommercialSimResult {
  mode: typeof SIM_MODE;
  currency: string;
  saas: SaasSimResult;
  marketplace: MarketplaceSimResult;
  ecosystem: EcosystemSimResult;
  /** Legacy top-level fields kept for AO / older clients. */
  deltaMrrMinor: number;
  estimatedCommissionMinor: number;
  notes: string[];
  assumptions: string[];
}

function normalizeSaas(raw: SaasSimInput | undefined, currency: string, legacy?: CommercialSimInput): SaasSimInput {
  const s = raw ?? {};
  const hasNested = raw != null && Object.keys(raw).length > 0;
  if (hasNested) return s;
  // Legacy: proposedMrrMinor was treated as MRR itself (not commission basis).
  if (legacy?.proposedMrrMinor != null || legacy?.currentMrrMinor != null) {
    return {
      currency,
      planPriceMinor: asInt(legacy?.proposedMrrMinor ?? legacy?.currentMrrMinor ?? 0, 0, MAX_MINOR),
      interval: 'MONTHLY',
      includedSeats: 0,
      seatCount: 0,
      extraSeatPriceMinor: 0,
      addonPriceMinor: 0,
      trialDays: 0,
      tenantCount: 1,
      currentMrrMinor: asInt(legacy?.currentMrrMinor ?? 0, 0, MAX_MINOR),
    };
  }
  return s;
}

function normalizeMarketplace(raw: MarketplaceSimInput | undefined, currency: string, legacy?: CommercialSimInput): MarketplaceSimInput {
  const m = raw ?? {};
  const hasNested = raw != null && Object.keys(raw).length > 0;
  if (hasNested) return m;
  // Legacy commissionBps + bookings — must NOT use SaaS MRR as ATV.
  if (legacy?.commissionBps != null || legacy?.bookingsPerMonth != null) {
    return {
      currency,
      bookingsPerMonth: asInt(legacy?.bookingsPerMonth ?? 0, 0, MAX_COUNT),
      ordersPerMonth: 0,
      averageTicketMinor: 0,
      feeType: 'PERCENT',
      percentBps: asInt(legacy?.commissionBps ?? 0, 0, MAX_BPS),
      flatMinor: 0,
      minMinor: null,
      maxMinor: null,
      cancellationRateBps: 0,
      refundRateBps: 0,
    };
  }
  return m;
}

export function simulateSaas(input: SaasSimInput = {}): SaasSimResult {
  const currency = asCurrency(input.currency, 'EGP');
  const interval = input.interval === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY';
  const planPriceMinor = asInt(input.planPriceMinor, 0, MAX_MINOR);
  const includedSeats = asInt(input.includedSeats, 0, MAX_COUNT);
  const seatCount = asInt(input.seatCount, 0, MAX_COUNT);
  const extraSeatPriceMinor = asInt(input.extraSeatPriceMinor, 0, MAX_MINOR);
  const addonPriceMinor = asInt(input.addonPriceMinor, 0, MAX_MINOR);
  const trialDays = asInt(input.trialDays, 0, MAX_TRIAL_DAYS);
  const tenantCount = Math.max(1, asInt(input.tenantCount, 1, MAX_COUNT, 1));
  const currentMrrMinor = asInt(input.currentMrrMinor, 0, MAX_MINOR);

  const overageSeats = Math.max(0, seatCount - includedSeats);
  const seatOverageMinor = overageSeats * extraSeatPriceMinor;
  const perTenantPeriodMinor = planPriceMinor + seatOverageMinor + addonPriceMinor;
  const periodTotal = perTenantPeriodMinor * tenantCount;
  // Monthly equivalent (MRR): annual ÷ 12 with half-up.
  const grossMrrMinor = interval === 'ANNUAL' ? moneyMulDiv(periodTotal, 1, 12) : periodTotal;
  // Trial: unpaid days in a 30-day recognition month → recognized = gross × (30 − trialDays) / 30, floored at 0.
  const paidDays = Math.max(0, 30 - Math.min(30, trialDays));
  const recognizedMrrMinor = trialDays <= 0 ? grossMrrMinor : moneyMulDiv(grossMrrMinor, paidDays, 30);
  const deltaMrrMinor = recognizedMrrMinor - currentMrrMinor;

  const assumptions = [
    `currency=${currency}`,
    `interval=${interval}`,
    `seats=${seatCount} included=${includedSeats} extraSeatMinor=${extraSeatPriceMinor}`,
    `addonsMinor=${addonPriceMinor}`,
    `tenants=${tenantCount}`,
    `trialDays=${trialDays} (recognized against 30-day month)`,
    'SaaS math is SIMULATED — no plan prices or subscriptions written',
  ];

  return {
    currency,
    interval,
    planPriceMinor,
    seatOverageMinor,
    addonPriceMinor,
    perTenantPeriodMinor,
    tenantCount,
    grossMrrMinor,
    trialDays,
    recognizedMrrMinor,
    currentMrrMinor,
    deltaMrrMinor,
    assumptions,
  };
}

function rateSpecFromMarketplace(m: MarketplaceSimInput): RateSpec {
  const feeType = m.feeType === 'FLAT' ? 'FLAT' : 'PERCENT';
  if (feeType === 'FLAT') {
    return parseRate({
      feeType: 'FLAT',
      flatMinor: asInt(m.flatMinor, 0, MAX_MINOR),
      minMinor: m.minMinor == null ? null : asInt(m.minMinor, 0, MAX_MINOR),
      maxMinor: m.maxMinor == null ? null : asInt(m.maxMinor, 0, MAX_MINOR),
    });
  }
  return parseRate({
    feeType: 'PERCENT',
    percentBps: asInt(m.percentBps, 0, MAX_BPS),
    minMinor: m.minMinor == null ? null : asInt(m.minMinor, 0, MAX_MINOR),
    maxMinor: m.maxMinor == null ? null : asInt(m.maxMinor, 0, MAX_MINOR),
  });
}

export function simulateMarketplace(input: MarketplaceSimInput = {}): MarketplaceSimResult {
  const currency = asCurrency(input.currency, 'EGP');
  const bookings = asInt(input.bookingsPerMonth, 0, MAX_COUNT);
  const orders = asInt(input.ordersPerMonth, 0, MAX_COUNT);
  const averageTicketMinor = asInt(input.averageTicketMinor, 0, MAX_MINOR);
  const cancellationRateBps = asInt(input.cancellationRateBps, 0, MAX_BPS);
  const refundRateBps = asInt(input.refundRateBps, 0, MAX_BPS);

  const volumeCount = bookings + orders;
  const completedCount = moneyMulDiv(volumeCount, MAX_BPS - cancellationRateBps, MAX_BPS);
  const grossGmvMinor = volumeCount * averageTicketMinor;
  const completedGmvMinor = completedCount * averageTicketMinor;

  const useMxRule = input.marketplacePercentBps != null && Number.isFinite(Number(input.marketplacePercentBps));
  let commissionEngine: MarketplaceSimResult['commissionEngine'] = 'COM2_RATE';
  let commissionPerCompletedMinor = 0;

  if (useMxRule) {
    commissionEngine = 'MARKETPLACE_RULE';
    const bps = asInt(input.marketplacePercentBps, 0, MAX_BPS);
    const cap = input.marketplaceCapMinor == null ? null : asInt(input.marketplaceCapMinor, 0, MAX_MINOR);
    commissionPerCompletedMinor = mxAmountMinor(averageTicketMinor, bps, cap);
  } else {
    const spec = rateSpecFromMarketplace(input);
    commissionPerCompletedMinor = computeCommissionMinor(averageTicketMinor, spec);
  }

  const accruedCommissionMinor = commissionPerCompletedMinor * completedCount;
  const refundReverseMinor = moneyMulDiv(accruedCommissionMinor, refundRateBps, MAX_BPS);
  const netCommissionMinor = Math.max(0, accruedCommissionMinor - refundReverseMinor);

  const assumptions = [
    `currency=${currency}`,
    `volume=bookings(${bookings})+orders(${orders})=${volumeCount}`,
    `ATV_minor=${averageTicketMinor} (eligible service after discounts; not SaaS MRR)`,
    `cancellationBps=${cancellationRateBps} → completed=${completedCount}`,
    `refundBps=${refundRateBps} reverses commission proportionally`,
    `engine=${commissionEngine}`,
    'Marketplace commission is SIMULATED — no commission ledger or policy rows written',
  ];

  return {
    currency,
    volumeCount,
    completedCount,
    averageTicketMinor,
    grossGmvMinor,
    completedGmvMinor,
    commissionEngine,
    commissionPerCompletedMinor,
    accruedCommissionMinor,
    refundReverseMinor,
    netCommissionMinor,
    assumptions,
  };
}

export function simulateEcosystem(saas: SaasSimResult, marketplace: MarketplaceSimResult): EcosystemSimResult {
  const currency = saas.currency === marketplace.currency ? saas.currency : saas.currency;
  const combinedPlatformTakeMinor = saas.recognizedMrrMinor + marketplace.netCommissionMinor;
  return {
    currency,
    saasRecognizedMrrMinor: saas.recognizedMrrMinor,
    marketplaceCompletedGmvMinor: marketplace.completedGmvMinor,
    marketplaceNetCommissionMinor: marketplace.netCommissionMinor,
    combinedPlatformTakeMinor,
    assumptions: [
      `currency=${currency} (explicit minor units)`,
      'combinedPlatformTake = SaaS recognized MRR + marketplace net commission',
      'marketplace GMV is labelled separately and is not platform take',
      'SaaS MRR never feeds marketplace commission basis',
      'SIMULATED only — Gate D / live Pay unchanged',
    ],
  };
}

/**
 * Full commercial dry-run. Pure: does not mutate `input` or any live state.
 * Legacy top-level fields remain for Scenario E/N and older ops clients.
 */
export function simulateCommercial(input: CommercialSimInput = {}): CommercialSimResult {
  const currency = asCurrency(input.currency ?? input.saas?.currency ?? input.marketplace?.currency, 'EGP');
  const saasIn = normalizeSaas(input.saas, currency, input);
  const mxIn = normalizeMarketplace(input.marketplace, currency, input);

  const saas = simulateSaas({ ...saasIn, currency: asCurrency(saasIn.currency, currency) });
  const marketplace = simulateMarketplace({ ...mxIn, currency: asCurrency(mxIn.currency, currency) });
  const ecosystem = simulateEcosystem(saas, marketplace);

  const assumptions = [
    ...saas.assumptions,
    ...marketplace.assumptions,
    ...ecosystem.assumptions,
  ];

  const notes = [
    'SIMULATED only — no prices, commissions, subscriptions or ledger rows changed',
    'Not a live Pay path; Gate D remains separate',
    `currency=${currency}`,
  ];

  return {
    mode: SIM_MODE,
    currency,
    saas,
    marketplace,
    ecosystem,
    deltaMrrMinor: saas.deltaMrrMinor,
    estimatedCommissionMinor: marketplace.netCommissionMinor,
    notes,
    assumptions,
  };
}

/** Deep-freeze helper for mutation-invariant tests (does not claim Object.freeze on production path). */
export function freezeSimInput<T extends CommercialSimInput>(input: T): Readonly<T> {
  if (input.saas) Object.freeze(input.saas);
  if (input.marketplace) Object.freeze(input.marketplace);
  return Object.freeze(input);
}
