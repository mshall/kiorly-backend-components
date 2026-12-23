import { failoverPolicyProblems } from './pay-failover-gate';
import {
  WALLET_BRANDS, CAPABILITIES, CAPABILITY_LAYERS, CURRENCY_DIGITS, ENVIRONMENTS, LIFECYCLE_STATES, LIFECYCLE_TRANSITIONS, METHOD_FAMILIES, OPERATING_MODELS, ROUTING_STRATEGIES, SCOPE_DIMENSIONS,
  type Capability, type LifecycleState, type Merchant, type MerchantSelectionRule, type MethodFamily, type PayControlPlaneDoc, type PaymentContext, type ProviderAccount, type Scope, type ScopeDimension,
} from './types';

/**
 * Typed validation, inheritance and eligibility for the Kiorly Pay control plane (mandate sections 10-13, 16, 17). Pure.
 * Every error is a JSON-pointer-like path plus a reason, so the maker sees exactly what the checker would refuse.
 */

const ID = /^[a-z0-9][a-z0-9_.:-]{1,79}$/;
const CC = /^[A-Z]{2}$/;
/** Payment secret references name their store: `secret:/kiorly/<env>/<name>` (the deployment's bound store) or `env:NAME` (an injected variable). A bare path is refused (the store would be implicit); `aws-sm:` and `huawei-csms:` are refused (cloud-pinned). */
const SECRET_REF = /^(secret:\/kiorly\/[a-z0-9-]+\/[a-z0-9/_-]+|env:[A-Z][A-Z0-9_]{1,127})$/;
const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);

export function validateControlPlane(raw: unknown): string[] {
  const e: string[] = [];
  if (!isObj(raw)) return ['/ must be an object'];
  const d = raw as unknown as PayControlPlaneDoc;
  if (d.schemaVersion !== 1) e.push('/schemaVersion must be 1');
  for (const k of ['legalEntities', 'providers', 'providerAccounts', 'merchants', 'countryProfiles', 'overrides', 'restrictions'] as const) if (!Array.isArray(d[k])) e.push(`/${k} must be an array`);
  if (e.length) return e;
  const uniq = (list: { id: string }[], path: string) => { const seen = new Set<string>(); list.forEach((x, i) => { if (!ID.test(String(x?.id ?? ''))) e.push(`${path}/${i}/id is not a valid id`); if (seen.has(x.id)) e.push(`${path}/${i}/id ${x.id} is duplicated`); seen.add(x.id); }); return seen; };
  const les = uniq(d.legalEntities, '/legalEntities');
  d.legalEntities.forEach((l, i) => {
    if (!CC.test(l.country)) e.push(`/legalEntities/${i}/country must be an ISO country code`); if (!l.name) e.push(`/legalEntities/${i}/name is required`);
    if (l.nameAr !== undefined && (typeof l.nameAr !== 'string' || !l.nameAr.trim() || l.nameAr.length > 200)) e.push(`/legalEntities/${i}/nameAr must be a non-empty string`);
    const t = l.commissionInvoiceTax;
    if (t !== undefined && t !== null && (!isObj(t) || !Number.isSafeInteger(t.rateBps) || t.rateBps < 0 || t.rateBps > 10_000 || typeof t.labelEn !== 'string' || !t.labelEn.trim() || typeof t.labelAr !== 'string' || !t.labelAr.trim())) e.push(`/legalEntities/${i}/commissionInvoiceTax needs rateBps 0-10000 and labelEn and labelAr (or null)`);
  });
  const providers = uniq(d.providers, '/providers');
  d.providers.forEach((p, i) => { if (!p.adapter) e.push(`/providers/${i}/adapter is required`); if (!/^\d+\.\d+\.\d+$/.test(String(p.adapterVersion ?? ''))) e.push(`/providers/${i}/adapterVersion must be semver`); });
  const accounts = uniq(d.providerAccounts, '/providerAccounts');
  d.providerAccounts.forEach((a, i) => {
    const p = `/providerAccounts/${i}`;
    if (!providers.has(a.providerId)) e.push(`${p}/providerId ${a.providerId} is not registered`);
    if (!les.has(a.legalEntityId)) e.push(`${p}/legalEntityId ${a.legalEntityId} is unknown`);
    if (!(ENVIRONMENTS as readonly string[]).includes(a.environment)) e.push(`${p}/environment must be one of ${ENVIRONMENTS.join(', ')}`);
    if (!(LIFECYCLE_STATES as readonly string[]).includes(a.lifecycle)) e.push(`${p}/lifecycle is not a lifecycle state`);
    if (!arr(a.countries).length || !arr(a.countries).every((c) => CC.test(String(c)))) e.push(`${p}/countries must be ISO country codes`);
    if (!arr(a.currencies).length || !arr(a.currencies).every((c) => String(c) in CURRENCY_DIGITS)) e.push(`${p}/currencies must be supported ISO 4217 codes`);
    if (!arr(a.operatingModels).length || !arr(a.operatingModels).every((m) => (OPERATING_MODELS as readonly string[]).includes(String(m)))) e.push(`${p}/operatingModels must be STANDALONE, MARKETPLACE or SAAS`);
    if (!['PLATFORM', 'MERCHANT'].includes(a.ownership)) e.push(`${p}/ownership must be PLATFORM or MERCHANT`);
    if (!isObj(a.secretRefs)) e.push(`${p}/secretRefs must be an object of secret reference names`);
    else for (const [k, v] of Object.entries(a.secretRefs)) if (typeof v !== 'string' || !SECRET_REF.test(v)) e.push(`${p}/secretRefs/${k} must be a secret reference with its store (secret:/kiorly/<env>/<name> or env:NAME); never a value, a bare path or a cloud-pinned reference`);
    if (arr(a.capabilities).some((c) => (c as { capability?: string }).capability === 'MARKETPLACE_SPLIT' && (c as { layers?: { productionApproved?: boolean } }).layers?.productionApproved)) e.push(`${p} MARKETPLACE_SPLIT cannot be production-approved in configuration: it needs the counsel-approved funds flow (G23, LG-INT-PAY-19)`);
    arr(a.capabilities).forEach((c0, j) => {
      const c = c0 as ProviderAccount['capabilities'][number];
      if (!(CAPABILITIES as readonly string[]).includes(c?.capability)) e.push(`${p}/capabilities/${j}/capability is unknown`);
      if (!arr(c?.methods).every((m) => (METHOD_FAMILIES as readonly string[]).includes(String(m)))) e.push(`${p}/capabilities/${j}/methods has an unknown method family`);
      if (c?.brands !== undefined && (!arr(c.brands).every((b) => (WALLET_BRANDS as readonly string[]).includes(String(b))) || !arr(c.methods).includes('wallet'))) e.push(`${p}/capabilities/${j}/brands are wallet brands (${WALLET_BRANDS.join(', ')}) on a grant that includes the wallet method`);
      if (!isObj(c?.layers) || !CAPABILITY_LAYERS.every((l) => typeof (c.layers as Record<string, unknown>)[l] === 'boolean')) e.push(`${p}/capabilities/${j}/layers must give all eight eligibility layers as booleans`);
      else if (c.layers.operational && !c.layers.implemented) e.push(`${p}/capabilities/${j} cannot be operational when it is not implemented`);
      else if (a.environment === 'LIVE' && c.layers.productionApproved && !(c.layers.sandboxVerified && c.layers.contractApproved)) e.push(`${p}/capabilities/${j} production approval needs sandbox verification and contract approval first`);
    });
    if (a.environment === 'LIVE' && ['ACTIVE', 'DEGRADED'].includes(a.lifecycle) && (!a.certifiedAt || !a.commercialApprovedAt)) e.push(`${p} a LIVE account can be ACTIVE only with certifiedAt and commercialApprovedAt recorded`);
    if (a.cost && (!(a.cost.fixedMinor === null || Number.isSafeInteger(a.cost.fixedMinor)) || !(a.cost.percentBps === null || (Number.isSafeInteger(a.cost.percentBps) && a.cost.percentBps >= 0 && a.cost.percentBps <= 10_000)))) e.push(`${p}/cost must hold whole minor units and basis points (or null = unknown)`);
    if (a.limits && a.limits.minAmountMinor !== undefined && a.limits.maxAmountMinor !== undefined && a.limits.minAmountMinor > a.limits.maxAmountMinor) e.push(`${p}/limits min is above max`);
    if (a.weight !== undefined && !(Number.isSafeInteger(a.weight) && a.weight >= 0 && a.weight <= 1000)) e.push(`${p}/weight must be 0-1000`);
  });
  const merchants = uniq(d.merchants, '/merchants');
  d.merchants.forEach((m, i) => {
    const p = `/merchants/${i}`;
    if (!m.tenantRef) e.push(`${p}/tenantRef is required`);
    if (!CC.test(m.country)) e.push(`${p}/country must be an ISO country code`);
    if (!(OPERATING_MODELS as readonly string[]).includes(m.operatingModel)) e.push(`${p}/operatingModel is unknown`);
    if (m.legalEntityId && !les.has(m.legalEntityId)) e.push(`${p}/legalEntityId is unknown`);
    const ob = m.onboarding;
    if (ob !== undefined) {
      if (!isObj(ob)) e.push(`${p}/onboarding must be an object`);
      else {
        for (const k of ['businessRegistrationRef', 'commercialAgreementRef', 'feeScheduleRef', 'commissionAgreementRef'] as const) if (ob[k] !== undefined && !/^[a-z][a-z0-9_-]{1,30}:[A-Za-z0-9_.:/-]{1,120}$/.test(String(ob[k]))) e.push(`${p}/onboarding/${k} must be a document reference (store:id), never the document`);
        if (ob.settlementBeneficiaryRef !== undefined && !/^ben_[A-Za-z0-9_-]{4,60}$/.test(String(ob.settlementBeneficiaryRef))) e.push(`${p}/onboarding/settlementBeneficiaryRef must be a beneficiary reference (ben_...), never an account number`);
        arr(ob.providerOnboarding).forEach((po0, k) => { const po = po0 as { providerAccountId?: string; state?: string }; if (!m.accounts.some((a) => a.providerAccountId === po?.providerAccountId)) e.push(`${p}/onboarding/providerOnboarding/${k} names an account the merchant does not use`); if (!['NOT_STARTED', 'SUBMITTED', 'PROVIDER_REVIEW', 'APPROVED', 'REJECTED'].includes(String(po?.state))) e.push(`${p}/onboarding/providerOnboarding/${k}/state is unknown`); });
        if (m.status === 'ACTIVE' && arr(ob.providerOnboarding).length && !arr(ob.providerOnboarding).some((po) => (po as { state?: string }).state === 'APPROVED')) e.push(`${p} an ACTIVE merchant needs at least one APPROVED provider onboarding`);
      }
    }
    arr(m.accounts).forEach((l0, j) => {
      const l = l0 as Merchantlike; const acct = d.providerAccounts.find((a) => a.id === l.providerAccountId);
      if (!acct) e.push(`${p}/accounts/${j}/providerAccountId is unknown`);
      else {
        if (!acct.countries.includes(m.country)) e.push(`${p}/accounts/${j} provider account does not serve ${m.country}`);
        if (!acct.operatingModels.includes(m.operatingModel)) e.push(`${p}/accounts/${j} provider account is not approved for the ${m.operatingModel} operating model`);
      }
    });
  });
  const seenCc = new Set<string>();
  d.countryProfiles.forEach((c, i) => {
    const p = `/countryProfiles/${i}`;
    if (!CC.test(c.country)) e.push(`${p}/country must be an ISO country code`);
    if (seenCc.has(c.country)) e.push(`${p}/country ${c.country} is duplicated`); seenCc.add(c.country);
    if (!arr(c.currencies).every((x) => String(x) in CURRENCY_DIGITS) || !c.currencies.includes(c.defaultCurrency)) e.push(`${p}/currencies must be supported and include defaultCurrency`);
    if (!arr(c.settlementCurrencies).every((x) => String(x) in CURRENCY_DIGITS)) e.push(`${p}/settlementCurrencies must be supported`);
    if (!arr(c.methods).every((m) => (METHOD_FAMILIES as readonly string[]).includes(String(m)))) e.push(`${p}/methods has an unknown method family`);
    if (!arr(c.legalEntityIds).every((x) => les.has(String(x)))) e.push(`${p}/legalEntityIds has an unknown legal entity`);
    if (c.platformLegalEntityId !== undefined && (!les.has(c.platformLegalEntityId) || d.legalEntities.find((l) => l.id === c.platformLegalEntityId)?.country !== c.country)) e.push(`${p}/platformLegalEntityId must be a known legal entity of ${c.country}`);
    if (!(Number.isSafeInteger(c.refundWindowDays) && c.refundWindowDays >= 0 && c.refundWindowDays <= 730)) e.push(`${p}/refundWindowDays must be 0-730`);
    if (!c.timeZone) e.push(`${p}/timeZone is required`);
  });
  if (!isObj(d.routing)) e.push('/routing must be an object');
  else {
    if (!(ROUTING_STRATEGIES as readonly string[]).includes(d.routing.defaultStrategy)) e.push('/routing/defaultStrategy is unknown');
    if (d.routing.shadowStrategy && !(ROUTING_STRATEGIES as readonly string[]).includes(d.routing.shadowStrategy)) e.push('/routing/shadowStrategy is unknown');
    const rid = new Set<string>();
    arr(d.routing.rules).forEach((r0, i) => {
      const r = r0 as PayControlPlaneDoc['routing']['rules'][number]; const p = `/routing/rules/${i}`;
      if (!ID.test(String(r?.id ?? '')) || rid.has(r.id)) e.push(`${p}/id must be a unique id`); rid.add(r?.id);
      if (r.strategy && !(ROUTING_STRATEGIES as readonly string[]).includes(r.strategy)) e.push(`${p}/strategy is unknown`);
      for (const x of r.order ?? []) if (!accounts.has(x)) e.push(`${p}/order names unknown account ${x}`);
      for (const [x, w] of Object.entries(r.weights ?? {})) { if (!accounts.has(x)) e.push(`${p}/weights names unknown account ${x}`); if (!(Number.isSafeInteger(w) && w >= 0 && w <= 1000)) e.push(`${p}/weights/${x} must be 0-1000`); }
      if (r.strategy === 'WEIGHTED' && !Object.values(r.weights ?? {}).some((w) => w > 0)) e.push(`${p} a WEIGHTED rule needs at least one positive weight`);
      if (r.canary && (!accounts.has(r.canary.providerAccountId) || !(Number.isSafeInteger(r.canary.percent) && r.canary.percent >= 0 && r.canary.percent <= 50))) e.push(`${p}/canary needs a known account and a percent of 0-50`);
      if (r.match?.merchantId && !merchants.has(r.match.merchantId)) e.push(`${p}/match/merchantId is unknown`);
    });
  }
  d.overrides.forEach((o, i) => { e.push(...scopeErrors(o.scope, `/overrides/${i}/scope`)); if (!isObj(o.settings)) e.push(`/overrides/${i}/settings must be an object`); else e.push(...settingsErrors(o.settings, `/overrides/${i}/settings`)); });
  const defaults = new Map<string, number>();
  d.merchants.forEach((m, i) => {
    if (m.isDefault !== undefined && typeof m.isDefault !== 'boolean') e.push(`/merchants/${i}/isDefault must be true or false`);
    if (m.isDefault === true) { const k = `${m.tenantRef}|${m.product}`; if (defaults.has(k)) e.push(`/merchants/${i}/isDefault: merchant ${d.merchants[defaults.get(k)!].id} is already the default for this organisation and product`); else defaults.set(k, i); }
    if (m.displayName !== undefined && !(isObj(m.displayName) && [m.displayName.en, m.displayName.ar].every((x) => typeof x === 'string' && x.trim().length > 0 && x.length <= 80))) e.push(`/merchants/${i}/displayName needs en and ar (1-80 characters)`);
  });
  e.push(...failoverPolicyProblems(d.failoverPolicy, d.providerAccounts.map((a) => a.id)));
  if (d.merchantSelection !== undefined && !Array.isArray(d.merchantSelection)) e.push('/merchantSelection must be an array');
  arr(d.merchantSelection).forEach((r0, i) => {
    const r = r0 as MerchantSelectionRule; const p = `/merchantSelection/${i}`;
    if (!isObj(r)) { e.push(`${p} must be an object`); return; }
    if (r.scope !== undefined) { if (!isObj(r.scope)) e.push(`${p}/scope must be an object`); else for (const k of Object.keys(r.scope)) if (!['product', 'tenantRef', 'country'].includes(k)) e.push(`${p}/scope/${k} is not a merchant-selection scope (product, tenantRef, country)`); }
    if (r.scope?.country !== undefined && !CC.test(r.scope.country)) e.push(`${p}/scope/country must be an ISO country code`);
    if (!['DEFAULT_MERCHANT', 'PREFER_OPERATING_MODEL', 'REQUIRE_CHOICE'].includes(r.strategy)) e.push(`${p}/strategy must be DEFAULT_MERCHANT, PREFER_OPERATING_MODEL or REQUIRE_CHOICE`);
    if (r.merchantId !== undefined) {
      const m = d.merchants.find((x) => x.id === r.merchantId);
      if (r.strategy !== 'DEFAULT_MERCHANT') e.push(`${p}/merchantId is only used by DEFAULT_MERCHANT`);
      if (!m) e.push(`${p}/merchantId is unknown`);
      else if (!r.scope?.tenantRef || m.tenantRef !== r.scope.tenantRef || (r.scope.product && m.product !== r.scope.product)) e.push(`${p}/merchantId needs a scope with that merchant's tenantRef (and product): a named merchant never applies to another organisation`);
    }
    if (r.strategy === 'PREFER_OPERATING_MODEL' && !(Array.isArray(r.preferOperatingModels) && r.preferOperatingModels.length && r.preferOperatingModels.every((x) => (OPERATING_MODELS as readonly string[]).includes(x)))) e.push(`${p}/preferOperatingModels must list operating models`);
  });
  const cbSeen = new Set<string>();
  arr(d.productCallbacks).forEach((c0, i) => {
    const c = c0 as { product?: string; url?: string; secretRef?: string }; const p = `/productCallbacks/${i}`;
    if (!c?.product || !/^[a-z][a-z0-9-]{1,40}$/.test(c.product) || cbSeen.has(c.product)) e.push(`${p}/product must be a unique product key`); cbSeen.add(String(c?.product));
    if (typeof c?.url !== 'string' || !/^https:\/\/[a-z0-9.-]+(:\d+)?(\/[^\s]*)?$/i.test(c.url)) e.push(`${p}/url must be an https URL`);
    if (typeof c?.secretRef !== 'string' || !SECRET_REF.test(c.secretRef)) e.push(`${p}/secretRef must be a secret reference with its store (secret: or env:)`);
  });
  d.restrictions.forEach((r, i) => { e.push(...scopeErrors(r.scope, `/restrictions/${i}/scope`)); if (!r.reason || r.reason.length < 5) e.push(`/restrictions/${i}/reason is required`); for (const x of r.denyProviderAccountIds ?? []) if (!accounts.has(x)) e.push(`/restrictions/${i} names unknown account ${x}`); });
  return e;
}
type Merchantlike = { providerAccountId: string };

function scopeErrors(s: unknown, path: string): string[] {
  if (!isObj(s)) return [`${path} must be an object`];
  return Object.keys(s).filter((k) => !(SCOPE_DIMENSIONS as readonly string[]).includes(k)).map((k) => `${path}/${k} is not a scope dimension`);
}

/** Typed settings that overrides may set. Anything else is refused (no free-form keys). */
export const SETTING_TYPES: Record<string, (v: unknown) => boolean> = {
  captureMode: (v) => v === 'AUTO' || v === 'MANUAL',
  threeDsMode: (v) => v === 'REQUIRED' || v === 'PREFERRED' || v === 'OFF',
  refundWindowDays: (v) => Number.isSafeInteger(v) && (v as number) >= 0 && (v as number) <= 730,
  maxAmountMinor: (v) => Number.isSafeInteger(v) && (v as number) > 0,
  minAmountMinor: (v) => Number.isSafeInteger(v) && (v as number) >= 0,
  checkoutExpiryMinutes: (v) => Number.isSafeInteger(v) && (v as number) >= 5 && (v as number) <= 10_080,
  savedMethodsAllowed: (v) => typeof v === 'boolean',
  fraudMode: (v) => v === 'OFF' || v === 'SHADOW' || v === 'FLAG',
};
function settingsErrors(s: Record<string, unknown>, path: string): string[] {
  const e: string[] = [];
  for (const [k, v] of Object.entries(s)) { const t = SETTING_TYPES[k]; if (!t) e.push(`${path}/${k} is not a known setting`); else if (!t(v)) e.push(`${path}/${k} has an invalid value`); }
  return e;
}

/** A transition between two documents: every provider account that changed lifecycle must follow LIFECYCLE_TRANSITIONS; accounts are never removed once used (history keeps references). */
export function transitionErrors(prev: PayControlPlaneDoc, next: PayControlPlaneDoc, usedAccountIds: Set<string> = new Set()): string[] {
  const e: string[] = [];
  for (const a of prev.providerAccounts) {
    const n = next.providerAccounts.find((x) => x.id === a.id);
    if (!n) { if (usedAccountIds.has(a.id) || !['REGISTERED', 'CONFIGURED'].includes(a.lifecycle)) e.push(`provider account ${a.id} cannot be removed (it is referenced by history); move it to RETIRED instead`); continue; }
    if (n.lifecycle !== a.lifecycle && !LIFECYCLE_TRANSITIONS[a.lifecycle].includes(n.lifecycle) && (n.environment === 'LIVE' || n.lifecycle === 'RETIRED' || a.lifecycle === 'RETIRED')) e.push(`provider account ${a.id}: ${a.lifecycle} -> ${n.lifecycle} is not an allowed lifecycle transition`);
    if (n.lifecycle === 'ACTIVE' && a.lifecycle === 'SANDBOX_VERIFIED' && n.environment === 'LIVE') e.push(`provider account ${a.id}: a LIVE account goes through CERTIFIED and APPROVED before ACTIVE`);
    if (n.providerId !== a.providerId || n.legalEntityId !== a.legalEntityId || n.environment !== a.environment) e.push(`provider account ${a.id}: provider, legal entity and environment are fixed once registered (register a new account instead)`);
  }
  for (const n of next.providerAccounts) if (n.environment === 'LIVE' && !prev.providerAccounts.some((a) => a.id === n.id) && !['REGISTERED', 'CONFIGURED'].includes(n.lifecycle)) e.push(`LIVE provider account ${n.id} must start as REGISTERED or CONFIGURED (registration never authorises production)`); // SIMULATED and SANDBOX accounts may be registered ready to use
  for (const p of prev.providers) if (!next.providers.some((x) => x.id === p.id) && prev.providerAccounts.some((a) => a.providerId === p.id)) e.push(`provider ${p.id} cannot be removed while accounts reference it`);
  return e;
}

// ───────────── inheritance (mandate section 12) ─────────────

/** Fixed precedence, least specific first. A more specific scope overrides a less specific one, unless the less specific one is locked. */
const PRECEDENCE: readonly ScopeDimension[] = ['environment', 'region', 'country', 'legalEntityId', 'product', 'vertical', 'tenantRef', 'merchantId', 'providerAccountId', 'method', 'currency'];
const rank = (s: Scope) => PRECEDENCE.reduce((r, dim, i) => (s[dim] !== undefined ? r + 2 ** i : r), 0);
export type ScopeContext = Partial<Record<ScopeDimension, string>>;
const matches = (s: Scope, c: ScopeContext) => Object.entries(s).every(([k, v]) => c[k as ScopeDimension] === v);

export interface ResolvedSettings { settings: Record<string, unknown>; trace: Array<{ key: string; value: unknown; scope: Scope; locked: boolean; ignored?: 'LOCKED_ABOVE' }> }

/** Deterministic: overrides sorted by specificity then by position; a locked key set by a wider scope wins over every narrower one. */
export function resolveSettings(doc: PayControlPlaneDoc, ctx: ScopeContext, defaults: Record<string, unknown> = {}): ResolvedSettings {
  const out: Record<string, unknown> = { ...defaults }; const locked = new Set<string>(); const trace: ResolvedSettings['trace'] = [];
  const list = doc.overrides.map((o, i) => ({ o, i })).filter((x) => matches(x.o.scope, ctx)).sort((a, b) => rank(a.o.scope) - rank(b.o.scope) || a.i - b.i);
  for (const { o } of list) for (const [k, v] of Object.entries(o.settings)) {
    if (locked.has(k)) { trace.push({ key: k, value: v, scope: o.scope, locked: !!o.locked, ignored: 'LOCKED_ABOVE' }); continue; }
    out[k] = v; trace.push({ key: k, value: v, scope: o.scope, locked: !!o.locked });
    if (o.locked) locked.add(k);
  }
  return { settings: out, trace };
}

// ───────────── eligibility (mandate section 11) ─────────────

export interface EligibilityVerdict { providerAccountId: string; eligible: boolean; reasons: string[] }

/** Hard constraints for one account and one payment context: every failed constraint is listed (explainable). */
export function eligibility(doc: PayControlPlaneDoc, a: ProviderAccount, ctx: PaymentContext, o: { suspended?: Set<string>; merchantAccountIds?: Set<string> | null } = {}): EligibilityVerdict {
  const r: string[] = [];
  const capability: Capability = ctx.capability ?? 'HOSTED_CHECKOUT';
  if (!['ACTIVE', 'DEGRADED'].includes(a.lifecycle)) r.push(`LIFECYCLE_${a.lifecycle}`);
  if (o.suspended?.has(a.id) || o.suspended?.has(`provider:${a.providerId}`)) r.push('KILL_SWITCH');
  if (a.environment !== ctx.environment) r.push(`ENVIRONMENT_${a.environment}`);
  if (!a.countries.includes(ctx.country)) r.push('COUNTRY');
  if (!a.currencies.includes(ctx.currency)) r.push('CURRENCY');
  if (a.limits?.minAmountMinor !== undefined && ctx.amountMinor < a.limits.minAmountMinor) r.push('AMOUNT_BELOW_MIN');
  if (a.limits?.maxAmountMinor !== undefined && ctx.amountMinor > a.limits.maxAmountMinor) r.push('AMOUNT_ABOVE_MAX');
  const grant = a.capabilities.find((g) => g.capability === capability && g.methods.includes(ctx.method));
  if (!grant) r.push(`CAPABILITY_${capability}_${ctx.method}`);
  else if (ctx.brand && !(grant.brands ?? []).includes(ctx.brand)) r.push(`BRAND_${ctx.brand}`);
  else {
    const needProd = ctx.environment === 'LIVE';
    for (const l of CAPABILITY_LAYERS) if (!grant.layers[l] && (needProd || l !== 'productionApproved')) r.push(`LAYER_${l}`);
  }
  const cp = doc.countryProfiles.find((c) => c.country === ctx.country);
  if (!cp) r.push('NO_COUNTRY_PROFILE');
  else { if (!cp.methods.includes(ctx.method)) r.push('METHOD_NOT_IN_COUNTRY'); if (!cp.currencies.includes(ctx.currency)) r.push('CURRENCY_NOT_IN_COUNTRY'); if (cp.legalEntityIds.length && !cp.legalEntityIds.includes(a.legalEntityId)) r.push('LEGAL_ENTITY_NOT_IN_COUNTRY'); }
  if (o.merchantAccountIds && !o.merchantAccountIds.has(a.id)) r.push('MERCHANT_ACCOUNT');
  for (const x of doc.restrictions) if (matches(x.scope, { ...ctx, providerAccountId: a.id } as ScopeContext) && (x.denyProviderAccountIds?.includes(a.id) || x.denyMethods?.includes(ctx.method as MethodFamily))) r.push(`RESTRICTED:${x.reason}`);
  return { providerAccountId: a.id, eligible: r.length === 0, reasons: r };
}

/** Methods a product may offer for a context: a method appears only when at least one account is fully eligible for it (capability-based UI, no provider names). */
export function availableMethods(doc: PayControlPlaneDoc, ctx: Omit<PaymentContext, 'method'>, o: Parameters<typeof eligibility>[3] = {}): Array<{ method: MethodFamily; brandingRequired: string[]; brands?: Array<{ brand: string; brandingRequired: boolean }> }> {
  const out: Array<{ method: MethodFamily; brandingRequired: string[]; brands?: Array<{ brand: string; brandingRequired: boolean }> }> = [];
  for (const m of METHOD_FAMILIES) {
    const ok = doc.providerAccounts.filter((a) => eligibility(doc, a, { ...ctx, method: m } as PaymentContext, o).eligible);
    const brands = m === 'wallet' ? [...new Set(ok.flatMap((a) => a.capabilities.filter((g) => g.capability === (ctx.capability ?? 'HOSTED_CHECKOUT') && g.methods.includes('wallet')).flatMap((g) => g.brands ?? [])))].map((b) => ({ brand: b, brandingRequired: b === 'apple_pay' || b === 'google_pay' })) : [];
    if (ok.length) out.push({ method: m, ...(brands.length ? { brands } : {}), brandingRequired: [...new Set(ok.map((a) => doc.providers.find((p) => p.id === a.providerId)).filter((p) => p?.brandingRequired).map((p) => p!.displayName))] });
  }
  return out;
}

export const lifecycleOf = (doc: PayControlPlaneDoc, accountId: string): LifecycleState | null => doc.providerAccounts.find((a) => a.id === accountId)?.lifecycle ?? null;

/** What a product sees of a merchant it may choose (never a provider name or account). */
export interface MerchantChoice { merchantId: string; operatingModel: Merchant['operatingModel']; country: string; legalEntityId: string | null; displayName: { en: string; ar: string } | null; isDefault: boolean }
export const merchantChoice = (m: Merchant): MerchantChoice => ({ merchantId: m.id, operatingModel: m.operatingModel, country: m.country, legalEntityId: m.legalEntityId ?? null, displayName: m.displayName ?? null, isDefault: m.isDefault === true });

export type MerchantSelection =
  | { merchant: Merchant; selectedBy: 'EXPLICIT' | 'ONLY_MERCHANT' | 'DEFAULT_MERCHANT' | 'OPERATING_MODEL'; candidates: Merchant[]; rule?: number }
  | { choiceRequired: true; candidates: Merchant[]; rule?: number }
  | { none: true };

/**
 * Which merchant a payment belongs to when the product did not name one (gap: 422 MERCHANT_AMBIGUOUS). Candidates are the organisation's ACTIVE merchants for the product.
 * One candidate: it. Several: the most specific merchant-selection rule decides (DEFAULT_MERCHANT, PREFER_OPERATING_MODEL or REQUIRE_CHOICE); with no rule a merchant marked isDefault wins;
 * otherwise the product must choose from `candidates`. Never guesses: a rule that cannot pick exactly one merchant answers choiceRequired. Pure.
 */
export function selectMerchant(doc: PayControlPlaneDoc, i: { product: string; tenantRef: string; country?: string; merchantId?: string }): MerchantSelection {
  const all = doc.merchants.filter((x) => x.tenantRef === i.tenantRef && x.product === i.product);
  const candidates = all.filter((x) => x.status === 'ACTIVE');
  if (i.merchantId) { const m = doc.merchants.find((x) => x.id === i.merchantId); return m ? { merchant: m, selectedBy: 'EXPLICIT', candidates } : { none: true }; }
  if (!candidates.length) return all.length ? { merchant: all[0], selectedBy: 'ONLY_MERCHANT', candidates } : { none: true }; // the caller refuses a merchant that is not ACTIVE
  if (candidates.length === 1) return { merchant: candidates[0], selectedBy: 'ONLY_MERCHANT', candidates };
  const countries = [...new Set(candidates.map((m) => m.country))]; const country = i.country ?? (countries.length === 1 ? countries[0] : undefined);
  const score = (r: MerchantSelectionRule) => (r.scope?.tenantRef ? 4 : 0) + (r.scope?.product ? 2 : 0) + (r.scope?.country ? 1 : 0);
  const matching = (doc.merchantSelection ?? []).map((r, idx) => ({ r, idx })).filter(({ r }) => (!r.scope?.tenantRef || r.scope.tenantRef === i.tenantRef) && (!r.scope?.product || r.scope.product === i.product) && (!r.scope?.country || r.scope.country === country));
  const best = matching.sort((a, b) => score(b.r) - score(a.r) || a.idx - b.idx)[0];
  const flagged = candidates.filter((m) => m.isDefault === true);
  if (!best) return flagged.length === 1 ? { merchant: flagged[0], selectedBy: 'DEFAULT_MERCHANT', candidates } : { choiceRequired: true, candidates };
  if (best.r.strategy === 'DEFAULT_MERCHANT') {
    const m = best.r.merchantId ? candidates.find((x) => x.id === best.r.merchantId) : flagged.length === 1 ? flagged[0] : undefined;
    return m ? { merchant: m, selectedBy: 'DEFAULT_MERCHANT', candidates, rule: best.idx } : { choiceRequired: true, candidates, rule: best.idx };
  }
  if (best.r.strategy === 'PREFER_OPERATING_MODEL') {
    for (const om of best.r.preferOperatingModels ?? []) { const ms = candidates.filter((m) => m.operatingModel === om); if (ms.length === 1) return { merchant: ms[0], selectedBy: 'OPERATING_MODEL', candidates, rule: best.idx }; if (ms.length > 1) break; }
    return { choiceRequired: true, candidates, rule: best.idx };
  }
  return { choiceRequired: true, candidates, rule: best.idx };
}
