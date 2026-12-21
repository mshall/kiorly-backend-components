/**
 * D-62 — configurable payment-processing fees, marketplace acquisition commission and tax configuration.
 *
 * PURE domain kernel: no I/O, no clock read, no Prisma, no ledger, no HTTP. It produces a CONFIG_ONLY fee breakdown and an
 * evidence assessment; it cannot collect, charge, hold or settle money and it never reports to any tax authority.
 *
 * What is configurable here (nothing is shipped as a value):
 *  - payment-processing fee (the provider's PSP charge on the patient payment): percentBps / fixedMinor / vatBps are CONFIG.
 *    A missing base value is NOT_CONFIGURED -> fee 0 with an explicit status; no price is invented. VAT on that fee is a
 *    statement line only (it is never added to the booked fee). `basisMinor`/`feeMinor` are a quote, not a ledger posting.
 *  - marketplace acquisition commission: resolved ONLY through the existing marketplace commission rules
 *    (`calculateMarketplaceCommission`). A direct provider-generated booking (KIORLY_DIRECT) is ALWAYS zero with reason
 *    KIORLY_DIRECT, even when an ACTIVE rule with bookingSource ANY or a nonzero rate exists. A configured rule applies only
 *    to a completed-and-paid marketplace booking. A separately contracted direct rate is outside this kernel.
 *  - tax on Kiorly's own acquisition fee: `feeTax` is CONFIG (rateBps + bilingual label). null = not configured -> no line,
 *    no rate invented; taxMinor 0. When configured, taxMinor is the half-up VAT line on the commission, reversed with it.
 *    It is shown on Kiorly's own fee documents only, never collected from the patient and never sent to a tax authority.
 *
 * Activation: real commission collection, applying a real tax rate, funds custody and settlement each need BOTH a recorded
 * commercial approval and a valid professional (counsel) approval. The default evidence has neither -> blocked. Even with
 * complete evidence this kernel stays CONFIG_ONLY (`realMoneyEnabled` is always false): it only reports what is missing.
 *
 * Founder directive D-62 (APPROVED_IMPLEMENTATION, 19 Dec 2026): "Implement configurable payment-processing fees, commission
 * rules and tax configuration. Direct provider-generated bookings should default to zero marketplace acquisition commission.
 * Do not activate real commission collection, tax rates, funds custody or settlement without applicable commercial and
 * professional approvals." See Docs/ACQUISITION_FEE_CONFIGURATION.md.
 */
import {
  calculateMarketplaceCommission,
  type MxBookingSource,
  type MxCalcInput,
  type MxCalcResult,
  type MxRuleRow,
} from './marketplace-commission';
import { counselProblems, type CounselSignoff } from './commission-policy';

export const ACQUISITION_FEE_CONFIG_VERSION = 'acquisition-fee-config-v1' as const;
/** Every result of this kernel is configuration only; there is no live collection/custody/settlement path here. */
export const ACQUISITION_FEE_MODE = 'CONFIG_ONLY' as const;
/** PostgreSQL INTEGER upper bound: every amount this kernel computes fits a minor-unit column. */
export const MAX_FEE_MINOR = 2_147_483_647;

export type AcquisitionFeeErrorCode = 'INVALID_CONFIG' | 'INVALID_INPUT' | 'INVALID_ACTIVATION';

export class AcquisitionFeeError extends Error {
  constructor(readonly code: AcquisitionFeeErrorCode, message: string, readonly problems: string[] = []) {
    super(message);
    this.name = 'AcquisitionFeeError';
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number => typeof v === 'number' && Number.isInteger(v) && v >= min && v <= max;
const allowed = ['percentBps', 'fixedMinor', 'vatBps'] as const;

// ───────────────────────── configuration ─────────────────────────

/** Payment-processing fee configuration. Every value is optional CONFIG; null = not configured (never defaulted). */
export interface ProcessingFeeConfig {
  /** Percent of the collected amount, integer basis points 0..10000. */
  percentBps: number | null;
  /** Fixed minor-unit amount per capture, 0..1_000_000. */
  fixedMinor: number | null;
  /** VAT rate on the processing-fee line, integer basis points 0..10000. Statement line only. */
  vatBps: number | null;
}

/** Tax line on Kiorly's own acquisition-fee documents. Mirrors the control-plane `commissionInvoiceTax` shape. */
export interface FeeTaxConfig {
  /** Integer basis points 0..10000. */
  rateBps: number;
  /** Bilingual label printed beside the line (never markup). */
  labelEn: string;
  labelAr: string;
}

/** One market's acquisition fee configuration. `feeTax: null` = no tax line configured. */
export interface AcquisitionFeeConfig {
  /** ISO country code of the market, e.g. EG. */
  market: string;
  /** ISO 4217 currency of every amount, e.g. EGP. */
  currency: string;
  processingFee: ProcessingFeeConfig;
  feeTax: FeeTaxConfig | null;
}

export const NO_PROCESSING_FEE: ProcessingFeeConfig = Object.freeze({ percentBps: null, fixedMinor: null, vatBps: null });

/** An explicitly empty configuration for a market: nothing configured, no rate invented. */
export function emptyAcquisitionFeeConfig(market: string, currency: string): AcquisitionFeeConfig {
  return parseAcquisitionFeeConfig({ market, currency, processingFee: { ...NO_PROCESSING_FEE }, feeTax: null });
}

const MAX_LABEL = 80;
const textLabel = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_LABEL && !/[<>]/.test(v);

/** Problems with a submitted or stored configuration. Empty = valid. Nothing is coerced or defaulted. */
export function acquisitionFeeConfigProblems(raw: unknown): string[] {
  const out: string[] = [];
  if (!isObj(raw)) return ['config must be an object'];
  for (const k of Object.keys(raw)) if (!['market', 'currency', 'processingFee', 'feeTax'].includes(k)) out.push(`unknown field ${k}`);
  if (typeof raw.market !== 'string' || !/^[A-Z]{2}$/.test(raw.market)) out.push('market must be a 2-letter uppercase code');
  if (typeof raw.currency !== 'string' || !/^[A-Z]{3}$/.test(raw.currency)) out.push('currency must be a 3-letter uppercase code');

  if (!isObj(raw.processingFee)) out.push('processingFee must be an object');
  else {
    const pf = raw.processingFee;
    for (const k of Object.keys(pf)) if (!(allowed as readonly string[]).includes(k)) out.push(`unknown field processingFee.${k}`);
    for (const k of allowed) if (pf[k] !== null && pf[k] !== undefined && typeof pf[k] !== 'number') out.push(`processingFee.${k} must be a number or null`);
    if (pf.percentBps !== null && pf.percentBps !== undefined && !isInt(pf.percentBps, 0, 10_000)) out.push('processingFee.percentBps must be an integer 0..10000 or null');
    if (pf.fixedMinor !== null && pf.fixedMinor !== undefined && !isInt(pf.fixedMinor, 0, 1_000_000)) out.push('processingFee.fixedMinor must be an integer 0..1000000 or null');
    if (pf.vatBps !== null && pf.vatBps !== undefined && !isInt(pf.vatBps, 0, 10_000)) out.push('processingFee.vatBps must be an integer 0..10000 or null');
    if (pf.percentBps === undefined || pf.fixedMinor === undefined || pf.vatBps === undefined) out.push('processingFee.percentBps, fixedMinor and vatBps must be present (use null for not configured)');
  }

  if (raw.feeTax !== null && raw.feeTax !== undefined) {
    if (!isObj(raw.feeTax)) out.push('feeTax must be an object or null');
    else {
      const t = raw.feeTax;
      for (const k of Object.keys(t)) if (!['rateBps', 'labelEn', 'labelAr'].includes(k)) out.push(`unknown field feeTax.${k}`);
      if (!isInt(t.rateBps, 0, 10_000)) out.push('feeTax.rateBps must be an integer 0..10000');
      if (!textLabel(t.labelEn)) out.push(`feeTax.labelEn must be plain text of 1..${MAX_LABEL} characters`);
      if (!textLabel(t.labelAr)) out.push(`feeTax.labelAr must be plain text of 1..${MAX_LABEL} characters`);
    }
  } else if (raw.feeTax === undefined) out.push('feeTax must be present (use null for not configured)');
  return out;
}

/** Strict parse. Refuses anything invalid; never fills a missing rate with a default. */
export function parseAcquisitionFeeConfig(raw: unknown): AcquisitionFeeConfig {
  const problems = acquisitionFeeConfigProblems(raw);
  if (problems.length) throw new AcquisitionFeeError('INVALID_CONFIG', 'Acquisition fee configuration is not valid', problems);
  const o = raw as Record<string, unknown>;
  const pf = o.processingFee as Record<string, number | null>;
  const t = o.feeTax as Record<string, unknown> | null;
  return {
    market: o.market as string,
    currency: o.currency as string,
    processingFee: { percentBps: pf.percentBps ?? null, fixedMinor: pf.fixedMinor ?? null, vatBps: pf.vatBps ?? null },
    feeTax: t ? { rateBps: t.rateBps as number, labelEn: t.labelEn as string, labelAr: t.labelAr as string } : null,
  };
}

// ───────────────────────── money helpers (integer minor units, half up) ─────────────────────────

/** Half-up percentage of a non-negative integer amount. Integer arithmetic only. */
function percentHalfUp(amountMinor: number, bps: number): number {
  if (amountMinor <= 0 || bps <= 0) return 0;
  return Math.floor((amountMinor * bps + 5_000) / 10_000);
}

/** Half-up percentage that follows the sign of the amount (a refund reverses the tax line with the fee). */
function signedPercentHalfUp(amountMinor: number, bps: number): number {
  if (amountMinor === 0 || bps === 0) return 0;
  const sign = amountMinor < 0 ? -1 : 1;
  return sign * percentHalfUp(Math.abs(amountMinor), bps);
}

// ───────────────────────── fee quotes (configuration only) ─────────────────────────

export interface ProcessingFeeQuote {
  status: 'CONFIGURED' | 'NOT_CONFIGURED';
  basisMinor: number;
  percentBps: number | null;
  fixedMinor: number | null;
  /** 0 when NOT_CONFIGURED. Never invented and never more than the basis (same cap as the Pay fee booking). */
  feeMinor: number;
  /** null when no VAT rate is configured: no tax line is produced and no rate is assumed. */
  vatBps: number | null;
  /** VAT on the processing-fee line, statement only. null = not configured; never added to feeMinor. */
  vatMinor: number | null;
}

/**
 * Resolve the payment-processing fee for one collected amount from CONFIG only. A missing base value yields
 * NOT_CONFIGURED + 0 (the caller books the PSP-reported fee when it has one; this kernel never guesses). This is a pure
 * quote: it does not post to the ledger and does not charge the patient.
 */
export function processingFeeQuote(config: ProcessingFeeConfig, amountMinor: number): ProcessingFeeQuote {
  if (!isObj(config)) throw new AcquisitionFeeError('INVALID_CONFIG', 'processingFee must be an object');
  const bad: string[] = [];
  for (const k of Object.keys(config)) if (!(allowed as readonly string[]).includes(k)) bad.push(`unknown field processingFee.${k}`);
  if (config.percentBps !== null && !isInt(config.percentBps, 0, 10_000)) bad.push('processingFee.percentBps must be an integer 0..10000 or null');
  if (config.fixedMinor !== null && !isInt(config.fixedMinor, 0, 1_000_000)) bad.push('processingFee.fixedMinor must be an integer 0..1000000 or null');
  if (config.vatBps !== null && !isInt(config.vatBps, 0, 10_000)) bad.push('processingFee.vatBps must be an integer 0..10000 or null');
  if (config.percentBps === undefined || config.fixedMinor === undefined || config.vatBps === undefined) bad.push('processingFee.percentBps, fixedMinor and vatBps are required (use null for not configured)');
  if (bad.length) throw new AcquisitionFeeError('INVALID_CONFIG', 'Processing fee configuration is not valid', bad);
  if (!isInt(amountMinor, 0, MAX_FEE_MINOR)) throw new AcquisitionFeeError('INVALID_INPUT', 'amountMinor must be an integer 0..MAX_FEE_MINOR');
  const base = { basisMinor: amountMinor, percentBps: config.percentBps, fixedMinor: config.fixedMinor };
  if (config.percentBps === null && config.fixedMinor === null) {
    return { status: 'NOT_CONFIGURED', ...base, feeMinor: 0, vatBps: config.vatBps, vatMinor: config.vatBps === null ? null : 0 };
  }
  const computed = percentHalfUp(amountMinor, config.percentBps ?? 0) + (config.fixedMinor ?? 0);
  const feeMinor = Math.min(amountMinor, computed);
  return { status: 'CONFIGURED', ...base, feeMinor, vatBps: config.vatBps, vatMinor: config.vatBps === null ? null : percentHalfUp(feeMinor, config.vatBps) };
}

export interface FeeTaxQuote {
  status: 'CONFIGURED' | 'NOT_CONFIGURED';
  rateBps: number | null;
  labelEn: string | null;
  labelAr: string | null;
  /** Tax on the commission line. 0 when not configured or when the commission is 0; negative on a reversal. */
  taxMinor: number;
}

/** VAT on Kiorly's own acquisition-fee line, from CONFIG only. Statement/config line; nothing is reported anywhere. */
export function feeTaxQuote(tax: FeeTaxConfig | null | undefined, commissionMinor: number): FeeTaxQuote {
  if (!Number.isInteger(commissionMinor) || Math.abs(commissionMinor) > MAX_FEE_MINOR) throw new AcquisitionFeeError('INVALID_INPUT', 'commissionMinor must be an integer within MAX_FEE_MINOR');
  if (!tax) return { status: 'NOT_CONFIGURED', rateBps: null, labelEn: null, labelAr: null, taxMinor: 0 };
  const bad: string[] = [];
  if (!isObj(tax)) bad.push('feeTax must be an object');
  else {
    for (const k of Object.keys(tax)) if (!['rateBps', 'labelEn', 'labelAr'].includes(k)) bad.push(`unknown field feeTax.${k}`);
    if (!isInt(tax.rateBps, 0, 10_000)) bad.push('feeTax.rateBps must be an integer 0..10000');
    if (!textLabel(tax.labelEn)) bad.push(`feeTax.labelEn must be plain text of 1..${MAX_LABEL} characters`);
    if (!textLabel(tax.labelAr)) bad.push(`feeTax.labelAr must be plain text of 1..${MAX_LABEL} characters`);
  }
  if (bad.length) throw new AcquisitionFeeError('INVALID_CONFIG', 'Fee tax configuration is not valid', bad);
  return { status: 'CONFIGURED', rateBps: tax.rateBps, labelEn: tax.labelEn, labelAr: tax.labelAr, taxMinor: signedPercentHalfUp(commissionMinor, tax.rateBps) };
}

export interface AcquisitionFeeQuoteInput {
  config: AcquisitionFeeConfig;
  /** ACTIVE marketplace commission rules only (the existing engine ignores every other status). */
  rules: readonly MxRuleRow[];
  /** Commission context; only a COMPLETED_PAID event is priced here. Reversals use the existing commission engine directly. */
  calc: MxCalcInput;
}

export interface AcquisitionFeeQuote {
  configVersion: typeof ACQUISITION_FEE_CONFIG_VERSION;
  mode: typeof ACQUISITION_FEE_MODE;
  /** Always false: producing a quote never moves or holds money. */
  movesFunds: false;
  market: string;
  currency: string;
  /** Eligible collected service amount after discounts (PSP and delivery fees excluded). */
  basisMinor: number;
  commission: MxCalcResult & { source: MxBookingSource };
  processingFee: ProcessingFeeQuote;
  feeTax: FeeTaxQuote;
}

/**
 * The one D-62 fee breakdown for a completed, paid booking. It delegates the commission to the existing marketplace
 * commission engine (so a direct provider-generated booking stays zero even if a misconfigured ANY/active rule exists),
 * then adds configuration-only processing-fee and tax lines. It writes nothing and returns mode CONFIG_ONLY.
 */
export function resolveAcquisitionFeeQuote(input: AcquisitionFeeQuoteInput): AcquisitionFeeQuote {
  if (!isObj(input) || !isObj(input.config) || !isObj(input.calc) || !Array.isArray(input.rules)) throw new AcquisitionFeeError('INVALID_INPUT', 'quote input needs config, rules and calc');
  const config = parseAcquisitionFeeConfig(input.config);
  const calc = input.calc;
  const problems: string[] = [];
  if (calc.event !== 'COMPLETED_PAID') problems.push('only a COMPLETED_PAID event is priced here; cancellations, no-shows and refunds are handled by the commission engine');
  if (calc.market !== config.market) problems.push('calc.market must equal config.market');
  if (!isInt(calc.collectedServiceMinor, 0, MAX_FEE_MINOR)) problems.push('calc.collectedServiceMinor must be an integer 0..MAX_FEE_MINOR');
  if (problems.length) throw new AcquisitionFeeError('INVALID_INPUT', 'Acquisition fee quote input is not valid', problems);

  const commission = calculateMarketplaceCommission(input.rules, calc);
  const source = calc.bookingSource;
  const basisMinor = Math.max(0, calc.collectedServiceMinor);
  return {
    configVersion: ACQUISITION_FEE_CONFIG_VERSION,
    mode: ACQUISITION_FEE_MODE,
    movesFunds: false,
    market: config.market,
    currency: config.currency,
    basisMinor,
    commission: { ...commission, source },
    processingFee: processingFeeQuote(config.processingFee, basisMinor),
    feeTax: feeTaxQuote(config.feeTax, commission.commissionMinor),
  };
}

// ───────────────────────── activation gate (evidence only; never enables) ─────────────────────────

/** The four real-money activations D-62 keeps closed until the applicable approvals exist. */
export const REAL_MONEY_ACTIVATIONS = ['COMMISSION_COLLECTION', 'TAX_RATE_APPLICATION', 'FUNDS_CUSTODY', 'SETTLEMENT'] as const;
export type RealMoneyActivation = (typeof REAL_MONEY_ACTIVATIONS)[number];

export const COMMERCIAL_APPROVAL_STATUSES = ['NOT_APPROVED', 'APPROVED', 'REJECTED'] as const;
export type CommercialApprovalStatus = (typeof COMMERCIAL_APPROVAL_STATUSES)[number];

/** A recorded commercial approval. The reference is an identifier of the signed approval, never the document itself. */
export interface CommercialApproval {
  status: CommercialApprovalStatus;
  reference: string;
  /** ISO date YYYY-MM-DD of the approval. */
  approvedOn: string;
}

export const COMMERCIAL_NOT_APPROVED: CommercialApproval = Object.freeze({ status: 'NOT_APPROVED', reference: '', approvedOn: '' });

/** Approval evidence supplied by the caller. Default/absent = neither approval exists. */
export interface FeeApprovalEvidence {
  commercial?: CommercialApproval | null;
  /** The COM-3 counsel sign-off record for the market (same shape as COMMISSION_COUNSEL_SIGNOFF). */
  professional?: CounselSignoff | null;
}

export interface ActivationAssessment {
  activation: RealMoneyActivation;
  mode: typeof ACQUISITION_FEE_MODE;
  /** Always false: this kernel never enables real money, whatever the evidence says. */
  realMoneyEnabled: false;
  /** True only when a commercial approval AND a clean counsel sign-off are both recorded. Evidence only. */
  approvalsComplete: boolean;
  missing: ('COMMERCIAL_APPROVAL' | 'PROFESSIONAL_APPROVAL')[];
}

const isIsoDate = (v: unknown): v is string => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && !Number.isNaN(Date.parse(v));

/** A commercial approval counts only when APPROVED, with a non-empty identifier reference and an ISO approval date. */
export function commercialApprovalValid(a: CommercialApproval | null | undefined): boolean {
  return !!a && isObj(a) && a.status === 'APPROVED' && typeof a.reference === 'string' && a.reference.trim().length > 0 && a.reference.length <= 200 && isIsoDate(a.approvedOn);
}

/** Counsel sign-off counts only when APPROVED or APPROVED_WITH_CONDITIONS, structurally valid, and it actually lists at least one approved mode or route. */
export function professionalApprovalValid(p: CounselSignoff | null | undefined): boolean {
  if (!p || typeof p !== 'object') return false;
  if (p.status !== 'APPROVED' && p.status !== 'APPROVED_WITH_CONDITIONS') return false;
  if (counselProblems(p).length > 0) return false;
  return (Array.isArray(p.collectionModes) && p.collectionModes.length > 0) || (Array.isArray(p.payoutRoutes) && p.payoutRoutes.length > 0);
}

/**
 * Assess whether the evidence needed to request a real-money activation is complete. Fail closed: null/absent evidence,
 * REJECTED, NOT_REVIEWED or a malformed record all count as missing. Even when complete, `realMoneyEnabled` stays false —
 * activation is decided outside this kernel, behind its own gated switch and audit, and never by a configuration document.
 */
export function assessRealMoneyActivation(activation: RealMoneyActivation, evidence?: FeeApprovalEvidence | null): ActivationAssessment {
  if (!(REAL_MONEY_ACTIVATIONS as readonly string[]).includes(activation)) throw new AcquisitionFeeError('INVALID_ACTIVATION', 'Unknown real-money activation');
  const e = isObj(evidence) ? evidence : {};
  const missing: ActivationAssessment['missing'] = [];
  if (!commercialApprovalValid(e.commercial as CommercialApproval | null | undefined)) missing.push('COMMERCIAL_APPROVAL');
  if (!professionalApprovalValid(e.professional as CounselSignoff | null | undefined)) missing.push('PROFESSIONAL_APPROVAL');
  return { activation, mode: ACQUISITION_FEE_MODE, realMoneyEnabled: false, approvalsComplete: missing.length === 0, missing };
}
