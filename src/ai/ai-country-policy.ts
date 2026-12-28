/**
 * Q-397 country-aware `providerConfig.ai` fields and the shipped country policy records (Q-393 policy 4.1-4.4, 6.2 D5; inventory 3.9).
 * All records here are code/config reviewed lists shipped EMPTY/false today: no environment variable, request body or admin UI sets them.
 */
import type { AiCountry } from './ai-types';
import { aiCountryCode, mergeAiRedaction, validateAiRedactionOverride, type AiRedactionPatterns } from './ai-redaction';

export interface AiDataResidency {
  cell: string;
  region: string;
}

export interface AiOperatorEndpoint {
  baseUrl: string;
  cell: string;
  region: string;
}

export interface AiCountryProductionBinding {
  provider: string;
  cell: string;
  region: string;
}

export interface AiCountryDefinition {
  country: AiCountry;
  /** Recorded production binding. EG: Frankfurt eu-central-1 (Path A). AE: none recorded yet (gate 5 refuses a local call). */
  productionBinding: AiCountryProductionBinding | null;
  /** Reviewed operator-hosted endpoint allow-list. Shipped empty: no local endpoint is permitted today. */
  operatorHostedEndpoints: readonly AiOperatorEndpoint[];
  /** Approved processing boundary default for this country; a providerConfig override cannot widen it. */
  dataResidency: AiDataResidency;
}

export type AiCountryPolicies = Readonly<Record<AiCountry, AiCountryDefinition>>;

export const AI_COUNTRY_POLICIES: AiCountryPolicies = Object.freeze({
  EG: Object.freeze({
    country: 'EG' as const,
    productionBinding: Object.freeze({ provider: 'aws', cell: 'frankfurt', region: 'eu-central-1' }),
    operatorHostedEndpoints: Object.freeze([]) as readonly AiOperatorEndpoint[],
    dataResidency: Object.freeze({ cell: 'frankfurt', region: 'eu-central-1' }),
  }),
  AE: Object.freeze({
    country: 'AE' as const,
    productionBinding: null,
    operatorHostedEndpoints: Object.freeze([]) as readonly AiOperatorEndpoint[],
    dataResidency: Object.freeze({ cell: 'uae', region: 'me-central-1' }),
  }),
}) as AiCountryPolicies;

/** Founder V22.5-D4: USD 30 monthly hard cap and USD 1 daily ceiling, integer micro-USD (1 USD = 1,000,000 micro-USD). */
export const AI_MONTHLY_CAP_MICRO_USD = 30_000_000;
export const AI_DAILY_CAP_MICRO_USD = 1_000_000;

export interface AiWorkflowBudget {
  monthlyMicroUsd?: number;
  dailyMicroUsd?: number;
}

export interface AiWorkflowProviderConfig {
  model?: string;
  budget?: AiWorkflowBudget;
}

export interface AiBudgetSlice {
  product: string;
  monthlyMicroUsd: number;
  dailyMicroUsd: number;
}

export interface AiProviderConfig {
  /** Parsed only when the resolved tenant market is a covered country. */
  country: AiCountry | null;
  countryKnown: boolean;
  // Existing MarketAiPackConfig-shaped fields, preserved unchanged (no hosted default is ever added).
  key?: string;
  enabled?: boolean;
  baseUrl?: string;
  model?: string;
  secretRef?: string | null;
  promptVersion?: string;
  // Q-397 additive fields.
  allowedAdapters: readonly string[];
  /** Literal boolean true only; absent, false, non-boolean, null or unknown is false. */
  externalAllowed: boolean;
  /** Effective approved boundary from the country policy. */
  dataResidency: AiDataResidency | null;
  /** Recorded requested value (never trusted to change dataResidency). */
  requestedDataResidency?: string;
  workflows: Readonly<Record<string, AiWorkflowProviderConfig>>;
  budgetSlice?: AiBudgetSlice;
  redaction: AiRedactionPatterns | null;
  redactionConfigValid: boolean;
  invalidRedactionPatterns: readonly string[];
}

const isRecord = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const own = (o: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const trimmed = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);

export function aiCountryDefinition(country: unknown, policies: AiCountryPolicies = AI_COUNTRY_POLICIES): AiCountryDefinition | null {
  const c = aiCountryCode(country);
  return c ? policies[c] ?? null : null;
}

function validBudgetValue(v: unknown, cap: number): boolean {
  return typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= cap;
}

function parseBudget(raw: unknown): AiWorkflowBudget | undefined {
  if (!isRecord(raw)) return undefined;
  const out: AiWorkflowBudget = {};
  let sawAny = false;
  if (own(raw, 'monthlyMicroUsd')) {
    sawAny = true;
    if (!validBudgetValue(raw.monthlyMicroUsd, AI_MONTHLY_CAP_MICRO_USD)) return undefined;
    out.monthlyMicroUsd = raw.monthlyMicroUsd as number;
  }
  if (own(raw, 'dailyMicroUsd')) {
    sawAny = true;
    if (!validBudgetValue(raw.dailyMicroUsd, AI_DAILY_CAP_MICRO_USD)) return undefined;
    out.dailyMicroUsd = raw.dailyMicroUsd as number;
  }
  return sawAny ? out : undefined;
}

function parseWorkflows(raw: unknown): Readonly<Record<string, AiWorkflowProviderConfig>> {
  if (!isRecord(raw)) return Object.freeze({});
  // Null-prototype accumulator: a JSON own `__proto__` key is data, never a prototype mutation (Q-591 N1).
  const out: Record<string, AiWorkflowProviderConfig> = Object.create(null) as Record<string, AiWorkflowProviderConfig>;
  for (const id of Object.keys(raw)) {
    const entry = raw[id];
    if (!isRecord(entry)) continue;
    const parsed: AiWorkflowProviderConfig = {};
    const model = trimmed(entry.model);
    if (model) parsed.model = model;
    const budget = parseBudget(entry.budget);
    if (budget) parsed.budget = budget;
    out[id] = Object.freeze(parsed);
  }
  // Object.fromEntries uses CreateDataProperty, so `__proto__` stays an own data property on a normal-prototype object.
  return Object.freeze(Object.fromEntries(Object.entries(out)));
}

function parseBudgetSlice(raw: unknown): AiBudgetSlice | undefined {
  if (!isRecord(raw)) return undefined;
  const product = trimmed(raw.product);
  if (!product) return undefined;
  if (!validBudgetValue(raw.monthlyMicroUsd, AI_MONTHLY_CAP_MICRO_USD)) return undefined;
  if (!validBudgetValue(raw.dailyMicroUsd, AI_DAILY_CAP_MICRO_USD)) return undefined;
  return { product, monthlyMicroUsd: raw.monthlyMicroUsd as number, dailyMicroUsd: raw.dailyMicroUsd as number };
}

function parseAllowedAdapters(raw: unknown): readonly string[] {
  if (!Array.isArray(raw)) return Object.freeze([]);
  const out: string[] = [];
  for (const v of raw) {
    const s = trimmed(v);
    if (s && !out.includes(s)) out.push(s);
  }
  return Object.freeze(out);
}

function requestedResidency(raw: unknown): string | undefined {
  const s = trimmed(raw);
  if (s) return s;
  if (isRecord(raw)) {
    const cell = trimmed(raw.cell);
    const region = trimmed(raw.region);
    if (cell || region) return `${cell ?? ''}:${region ?? ''}`;
  }
  return undefined;
}

/**
 * Parse `providerConfig.ai` for a resolved tenant market. Unknown/country-absent input never falls back to EG redaction or a hosted
 * provider; the returned config is fail closed (external false, no allowed adapters, no baseUrl/model default).
 */
export function parseAiProviderConfig(country: unknown, aiConfig: unknown): AiProviderConfig {
  const c = aiCountryCode(country);
  const definition = c ? AI_COUNTRY_POLICIES[c] : null;
  const o = isRecord(aiConfig) ? aiConfig : {};
  const baseUrl = trimmed(o.baseUrl);
  const model = trimmed(o.model);
  const key = trimmed(o.key);
  const promptVersion = trimmed(o.promptVersion);
  const secretRef = typeof o.secretRef === 'string' ? (o.secretRef.trim() || undefined) : o.secretRef === null ? null : undefined;
  const requestedDataResidency = requestedResidency(o.dataResidency);

  let redaction: AiRedactionPatterns | null = null;
  let redactionConfigValid = true;
  let invalidRedactionPatterns: readonly string[] = Object.freeze([]);
  if (c) {
    const rawRedaction = own(o, 'redaction') ? o.redaction : null;
    const validation = validateAiRedactionOverride(rawRedaction);
    redactionConfigValid = validation.valid;
    invalidRedactionPatterns = Object.freeze([...validation.invalidFields]);
    redaction = mergeAiRedaction(c, rawRedaction);
  }

  return {
    country: c,
    countryKnown: !!c,
    ...(key ? { key } : {}),
    ...(typeof o.enabled === 'boolean' ? { enabled: o.enabled } : {}),
    ...(baseUrl ? { baseUrl } : {}),
    ...(model ? { model } : {}),
    ...(secretRef !== undefined ? { secretRef } : {}),
    ...(promptVersion ? { promptVersion } : {}),
    allowedAdapters: parseAllowedAdapters(o.allowedAdapters),
    externalAllowed: o.externalAllowed === true,
    dataResidency: definition ? { ...definition.dataResidency } : null,
    ...(requestedDataResidency ? { requestedDataResidency } : {}),
    workflows: parseWorkflows(o.workflows),
    ...(parseBudgetSlice(o.budgetSlice) ? { budgetSlice: parseBudgetSlice(o.budgetSlice) } : {}),
    redaction,
    redactionConfigValid,
    invalidRedactionPatterns,
  };
}

/** Convenience: read `providerConfig.ai` from a tenant providerConfig object. Missing/non-object input behaves like {}. */
export function parseProviderConfigAi(country: unknown, providerConfig: unknown): AiProviderConfig {
  const ai = isRecord(providerConfig) && own(providerConfig, 'ai') ? providerConfig.ai : undefined;
  return parseAiProviderConfig(country, ai);
}

