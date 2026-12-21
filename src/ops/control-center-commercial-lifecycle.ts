/**
 * R11-14..17 — Commercial Management lifecycle helpers (pure, no I/O).
 *
 * Reuses site-plans / plan-price proposals / offers / commercial-selection /
 * commercial-simulate. Never a second catalogue or ledger. Missing partner
 * doors stay UNAVAILABLE; amounts are never invented.
 */
import { COM_HISTORY_PRODUCTS, type ComHistoryProduct } from './control-center-commercial-scope';

export const LIFECYCLE_VERBS = [
  'create', 'edit', 'clone', 'version', 'configureEntitlements',
  'validate', 'simulate', 'approve', 'schedule', 'activate',
  'hide', 'pauseNewSales', 'resume', 'retire', 'archive', 'restore',
] as const;
export type LifecycleVerb = (typeof LIFECYCLE_VERBS)[number];

export const OFFER_LIFECYCLE_VERBS = [
  'draft', 'validate', 'simulate', 'approve', 'schedule', 'activate', 'pause', 'expire',
] as const;

export type VerbSupport = 'REAL' | 'RESIDUAL';

export type VerbRecord = {
  verb: string;
  support: VerbSupport;
  domain: string;
  residual?: string;
};

/** Clinic signed PATCH /plans/:id currently accepts nameEn, nameAr, isPublic, sortOrder. */
export const CLINIC_SIGNED_PATCH_FIELDS = ['nameEn', 'nameAr', 'isPublic', 'sortOrder'] as const;

export const PACKAGE_METADATA_ROLES: readonly string[] = [
  'platform_owner', 'super_admin', 'business_super_admin', 'kiorly_admin',
];

export function canMutatePackageMetadata(roles: readonly string[]): boolean {
  return roles.some((r) => PACKAGE_METADATA_ROLES.includes(r));
}

/**
 * Pause / hide / retire / archive stop NEW public sales. Existing subscriber
 * rows are never mutated by these verbs.
 */
export const PAUSE_DOES_NOT_INTERRUPT_SUBSCRIBERS = true as const;

export function clinicPausePatch(verb: 'hide' | 'pauseNewSales' | 'retire' | 'archive'): { isPublic: false } {
  void verb;
  return { isPublic: false };
}

export function clinicResumePatch(verb: 'resume' | 'restore'): { isPublic: true } {
  void verb;
  return { isPublic: true };
}

export type VerticalDoor = {
  product: ComHistoryProduct;
  plansRead: VerbSupport;
  priceLifecycle: VerbSupport;
  packageLifecycle: VerbSupport;
  subscriptionMutation: VerbSupport;
  residual: string | null;
};

/** Partner doors that exist today. Radiology / Nursing plan-admin doors are absent. */
export function verticalDoors(): VerticalDoor[] {
  return [
    {
      product: 'CLINIC',
      plansRead: 'REAL',
      priceLifecycle: 'REAL',
      packageLifecycle: 'REAL',
      subscriptionMutation: 'RESIDUAL',
      residual: 'Clinic create/clone/entitlements use the signed plans door when it is deployed; a missing door fails closed. Subscription mutation stays residual. Hide/pause/resume map to isPublic. Existing subscribers keep their PlanPrice version.',
    },
    {
      product: 'PHARMACY',
      plansRead: 'REAL',
      priceLifecycle: 'REAL',
      packageLifecycle: 'REAL',
      subscriptionMutation: 'RESIDUAL',
      residual: 'Pharmacy editions are product-owned (LITE|PRO|CHAIN). Public hide/pause uses site content visible flag. No signed subscription mutation door.',
    },
    {
      product: 'LAB',
      plansRead: 'REAL',
      priceLifecycle: 'REAL',
      packageLifecycle: 'REAL',
      subscriptionMutation: 'RESIDUAL',
      residual: 'Lab editions are product-owned (LITE|PRO|CHAIN). Public hide/pause uses site content visible flag. No signed subscription mutation door.',
    },
    {
      product: 'DENTAL',
      plansRead: 'REAL',
      priceLifecycle: 'REAL',
      packageLifecycle: 'RESIDUAL',
      subscriptionMutation: 'RESIDUAL',
      residual: 'Dental signed GET/POST /api/v1/marketplace/v1/plans[+ /prices] when host is set. Unset host ⇒ NO_ACTIVE_PRICE / UNAVAILABLE — never invent amounts. No Dental package metadata write door.',
    },
    {
      product: 'RADIOLOGY',
      plansRead: 'RESIDUAL',
      priceLifecycle: 'RESIDUAL',
      packageLifecycle: 'RESIDUAL',
      subscriptionMutation: 'RESIDUAL',
      residual: 'Radiology billing-subscriptions is a read projection. No signed plans/prices admin door — fail-closed UNAVAILABLE, never invent Egypt prices.',
    },
    {
      product: 'NURSE',
      plansRead: 'RESIDUAL',
      priceLifecycle: 'RESIDUAL',
      packageLifecycle: 'RESIDUAL',
      subscriptionMutation: 'RESIDUAL',
      residual: 'Nursing plans stay off the Clinic public catalogue. No signed Nursing plan-admin door — fail-closed UNAVAILABLE, never invent amounts.',
    },
  ];
}

export function lifecycleCatalogue(): {
  schema: 'kiorly.commercial-management.lifecycle.v1';
  competingCatalogue: false;
  pauseDoesNotInterruptSubscribers: true;
  priceAuthority: 'product-plan-price';
  frontendPriceAuthority: false;
  packageVerbs: VerbRecord[];
  offerVerbs: VerbRecord[];
  verticals: VerticalDoor[];
  products: readonly ComHistoryProduct[];
} {
  return {
    schema: 'kiorly.commercial-management.lifecycle.v1',
    competingCatalogue: false,
    pauseDoesNotInterruptSubscribers: PAUSE_DOES_NOT_INTERRUPT_SUBSCRIBERS,
    priceAuthority: 'product-plan-price',
    frontendPriceAuthority: false,
    products: COM_HISTORY_PRODUCTS,
    verticals: verticalDoors(),
    packageVerbs: [
      { verb: 'create', support: 'REAL', domain: 'Clinic signed POST /marketplace/v1/plans creates a missing PlanKey as DRAFT with no price. Other verticals stay DOMAIN_COMMAND_UNAVAILABLE. An undeployed Clinic door fails closed.', residual: 'Non-Clinic create and an undeployed Clinic door stay DOMAIN_COMMAND_UNAVAILABLE' },
      { verb: 'edit', support: 'REAL', domain: 'PATCH admin/kiorly-plans/clinic/:planId → Clinic PATCH /plans/:id (name/isPublic/sortOrder)' },
      { verb: 'clone', support: 'REAL', domain: 'Clinic signed POST /marketplace/v1/plans/:id/clone copies metadata and entitlements onto an unused PlanKey. Prices are not copied.', residual: 'Non-Clinic clone and an undeployed Clinic door stay DOMAIN_COMMAND_UNAVAILABLE' },
      { verb: 'version', support: 'REAL', domain: 'PlanPrice proposals (effective-dated append-only versions)' },
      { verb: 'configureEntitlements', support: 'REAL', domain: 'Clinic signed PUT /marketplace/v1/plans/:id/entitlements. Existing subscribers read the plan; prices stay unchanged.', residual: 'Non-Clinic entitlement writes and an undeployed Clinic door stay DOMAIN_COMMAND_UNAVAILABLE' },
      { verb: 'validate', support: 'REAL', domain: 'parsePriceInput + catalogue resolve' },
      { verb: 'simulate', support: 'REAL', domain: 'plan-price preview + commercial-simulate (SIMULATED, no writes)' },
      { verb: 'approve', support: 'REAL', domain: 'PlanPriceProposalService.approve (two-person + financialMutations gate)' },
      { verb: 'schedule', support: 'REAL', domain: 'KiorlyPlanPriceProposal.effectiveFrom / PlanPrice.validFrom' },
      { verb: 'activate', support: 'REAL', domain: 'Approve publishes through the product; Dental host unset fails closed' },
      { verb: 'hide', support: 'REAL', domain: 'Clinic isPublic=false; Pharmacy/Lab content visible=false. New sales stop; subscribers untouched' },
      { verb: 'pauseNewSales', support: 'REAL', domain: 'Same public-catalogue hide. Pause does not interrupt existing subscribers' },
      { verb: 'resume', support: 'REAL', domain: 'Clinic isPublic=true; Pharmacy/Lab content visible=true' },
      { verb: 'retire', support: 'REAL', domain: 'Clinic signed model: isPublic=false (no distinct RETIRED status on the signed DTO)' },
      { verb: 'archive', support: 'REAL', domain: 'Clinic signed model: isPublic=false (visibility DRAFT is not on the signed PATCH DTO)' },
      { verb: 'restore', support: 'REAL', domain: 'Clinic isPublic=true; Pharmacy/Lab content visible=true' },
    ],
    offerVerbs: [
      { verb: 'draft', support: 'REAL', domain: 'OffersService.create / edit' },
      { verb: 'validate', support: 'REAL', domain: 'parseOfferInput (strict; nothing defaulted)' },
      { verb: 'simulate', support: 'REAL', domain: 'OffersService.preview against live public catalogue' },
      { verb: 'approve', support: 'REAL', domain: 'OffersService.approve (two-person; future start; no overlap)' },
      { verb: 'schedule', support: 'REAL', domain: 'Offer.effectiveFrom / effectiveTo' },
      { verb: 'activate', support: 'REAL', domain: 'Approve publishes; liveOffers reads the window' },
      { verb: 'pause', support: 'REAL', domain: 'OffersService.rollback — takes the offer out of new sales; prices and existing subscriptions untouched' },
      { verb: 'expire', support: 'REAL', domain: 'isLive / effectiveTo. Published offers expire by clock; still-live offers must be paused (rollback)' },
    ],
  };
}

export function residualUnavailable(product: string, verb: string, detail: string) {
  return {
    ok: false as const,
    code: 'UNAVAILABLE' as const,
    status: 'UNAVAILABLE' as const,
    product,
    verb,
    faked: false as const,
    message: detail,
  };
}

const asObj = (v: unknown): Record<string, unknown> =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};

export function parseLifecycleProduct(raw: unknown):
  | { ok: true; product: ComHistoryProduct }
  | { ok: false; code: 'INVALID_PRODUCT'; message: string } {
  const product = String(raw ?? '').trim().toUpperCase();
  if (!(COM_HISTORY_PRODUCTS as readonly string[]).includes(product)) {
    return { ok: false, code: 'INVALID_PRODUCT', message: `product must be one of ${COM_HISTORY_PRODUCTS.join(', ')}` };
  }
  return { ok: true, product: product as ComHistoryProduct };
}

export function parsePackageVerb(raw: unknown):
  | { ok: true; verb: LifecycleVerb }
  | { ok: false; code: 'INVALID_VERB'; message: string } {
  const verb = String(raw ?? '').trim();
  if (!(LIFECYCLE_VERBS as readonly string[]).includes(verb)) {
    return { ok: false, code: 'INVALID_VERB', message: `verb must be one of ${LIFECYCLE_VERBS.join(', ')}` };
  }
  return { ok: true, verb: verb as LifecycleVerb };
}

/** Checkout / quote must ignore any client-supplied amount. The catalogue revision is the authority. */
export function stripClientPriceAuthority(body: unknown): Record<string, unknown> {
  const b = { ...asObj(body) };
  for (const k of ['amount', 'amountMinor', 'price', 'unitPrice', 'currencyAmount', 'clientAmount']) delete b[k];
  if (b.selection && typeof b.selection === 'object' && !Array.isArray(b.selection)) {
    const s = { ...(b.selection as Record<string, unknown>) };
    for (const k of ['amount', 'amountMinor', 'price']) delete s[k];
    b.selection = s;
  }
  return b;
}

export function checkoutAuthorityNote() {
  return {
    priceAuthority: 'GET /api/v1/public/plans catalogRevision + product PlanPrice',
    quoteAuthority: 'resolveCommercial recalculates from the live catalogue; client amounts are discarded',
    grandfathering: 'Existing contracts keep the PlanPrice version recorded on the subscription; a new checkout reads the in-force revision',
    pauseDoesNotInterruptSubscribers: true,
    frontendPriceAuthority: false,
  };
}

export type EligibilityInput = {
  market: string;
  product: string;
  plan: string;
  period: 'monthly' | 'annual';
  currency: string;
  channel?: string | null;
  amountMinor: number;
};

export type PublicOfferLike = {
  id: string;
  kind: 'PERCENT_OFF' | 'AMOUNT_OFF';
  value: number;
  currency: string | null;
  scope: {
    countries: string[]; currencies: string[]; sectors: string[]; channels: string[]; plans: string[]; periods: Array<'monthly' | 'annual'>;
  };
  effectiveFrom: string;
  effectiveTo: string | null;
};

/**
 * Deterministic eligibility: market + product scope, effective dates already
 * applied by the caller (live offers only), mutual exclusion via overlaps at
 * publish time, no stacking (largest single reduction). Caps are not in the
 * offer engine — residual, never invented.
 */
export function evaluateEligibility(
  live: PublicOfferLike[],
  input: EligibilityInput,
  helpers: {
    bestOffer: (
      offers: PublicOfferLike[],
      ctx: { country: string; currency: string; sector: string; channel: string | null; plan: string; period: 'monthly' | 'annual' },
      amountMinor: number,
    ) => { offer: PublicOfferLike; amountAfterMinor: number; savingMinor: number } | null;
  },
) {
  const sector = input.product.trim().toLowerCase();
  const ctx = {
    country: input.market.trim().toUpperCase(),
    currency: input.currency.trim().toUpperCase(),
    sector,
    channel: input.channel ?? null,
    plan: input.plan,
    period: input.period,
  };
  const scoped = live.filter((o) => {
    const s = o.scope;
    const hit = (xs: string[], v: string | null) => xs.length === 0 || (v !== null && xs.includes(v));
    return hit(s.countries, ctx.country) && hit(s.currencies, ctx.currency) && hit(s.sectors, ctx.sector)
      && hit(s.channels, ctx.channel) && hit(s.plans, ctx.plan)
      && (s.periods.length === 0 || s.periods.includes(ctx.period));
  });
  const hit = helpers.bestOffer(live, ctx, input.amountMinor);
  return {
    schema: 'kiorly.commercial-management.eligibility.v1',
    stacking: 'NONE' as const,
    mutualExclusion: 'OVERLAP_REFUSED_AT_PUBLISH' as const,
    caps: { support: 'RESIDUAL' as const, code: 'CAPS_NOT_IN_OFFER_ENGINE', message: 'Offer caps are not a field on the existing offers SoR; eligibility does not invent a cap.' },
    market: ctx.country,
    product: sector,
    eligibleOfferIds: scoped.map((o) => o.id).sort(),
    applied: hit ? { id: hit.offer.id, amountAfterMinor: hit.amountAfterMinor, savingMinor: hit.savingMinor } : null,
    appliesTo: 'NEW_SUBSCRIPTIONS' as const,
  };
}
