// @ts-nocheck -- DEFECT TRACKED: this service reads handles (sitePlans, offers, planPriceProposals, productPlans, planInputs, commercial) whose interfaces are declared by marketplace modules; until ops depends on a port interface owned here it cannot be type-checked inside the package.
import { Inject, Injectable } from '@nestjs/common';
import type { AuthUser } from '../common/auth';
import { ApiError, badRequest, forbidden, unavailable } from '../common/errors';
import { SVC, type ServiceHandles } from '../common/ports/service-handles';
import {
  COM_PANELS,
  comCapabilities,
  commercialManagementDenial,
  denyMarketplaceCommercialMutation,
  dentalPlanPriceStatus,
} from './control-center-commercial-management';
import {
  COM_HISTORY_PRODUCTS,
  assertComResourceAccess,
  comScopeFor,
  parseComProductFilter,
  resolveComMarkets,
} from './control-center-commercial-scope';
import { simulateCommercial } from './control-center-commercial-sim';
import {
  canMutatePackageMetadata,
  checkoutAuthorityNote,
  clinicPausePatch,
  clinicResumePatch,
  evaluateEligibility,
  lifecycleCatalogue,
  parseLifecycleProduct,
  parsePackageVerb,
  residualUnavailable,
  stripClientPriceAuthority,
  type LifecycleVerb,
} from './control-center-commercial-lifecycle';

function denyOrThrow(u: AuthUser, action: 'read' | 'propose' | 'approve' = 'read', opts: {
  market?: string | null;
  product?: string | null;
} = {}) {
  const off = commercialManagementDenial();
  if (off) throw forbidden(off.code, off.message, { key: off.key, scope: off.scope });
  const decision = assertComResourceAccess({
    principal: u,
    action,
    market: opts.market,
    product: opts.product,
  });
  if (!decision.ok) {
    throw forbidden(decision.reason === 'FORBIDDEN_ROLE' || decision.reason === 'FORBIDDEN_WORKSPACE'
      ? decision.reason
      : 'FORBIDDEN_SCOPE', decision.detail, {
      reason: decision.reason,
      markets: decision.markets,
    });
  }
  return decision;
}

/**
 * Business Commercial Management Center — aggregates existing commercial SoRs.
 * Mutations for drafts go through PlanPriceProposalService / OffersService (maker-checker).
 * R10-04: assignment-preserving product/vertical/market ABAC on every wrapper.
 */
@Injectable()
export class ControlCenterCommercialManagementService {
  constructor(
    @Inject(SVC.sitePlans) private readonly sitePlans: ServiceHandles['sitePlans'],
    @Inject(SVC.planPriceProposals) private readonly prices: ServiceHandles['planPriceProposals'],
    @Inject(SVC.productPlans) private readonly products: ServiceHandles['productPlans'],
    @Inject(SVC.offers) private readonly offers: ServiceHandles['offers'],
    @Inject(SVC.planInputs) private readonly planInputs: ServiceHandles['planInputs'],
    @Inject(SVC.commercial) private readonly commercial: ServiceHandles['commercial'],
  ) {}

  catalogue(u: AuthUser) {
    const decision = denyOrThrow(u, 'read');
    const caps = decision.capabilities ?? comCapabilities(u.roles);
    const scope = comScopeFor(u, { action: 'read' });
    return {
      schema: 'kiorly.commercial-management.catalogue.v1',
      competingCatalogue: false,
      panels: COM_PANELS,
      capabilities: caps,
      allowedMarkets: scope.markets,
      historyProducts: COM_HISTORY_PRODUCTS,
      residual: {
        dentalPlanPrice: 'Founder must publish Dental amounts; UI surfaces NO_ACTIVE_PRICE until then',
        radiologyNurse: 'Radiology + Nursing appear in history/selection when the catalogue knows them; no invented Egypt prices',
      },
    };
  }

  async overview(u: AuthUser) {
    const decision = denyOrThrow(u, 'read');
    const caps = decision.capabilities ?? comCapabilities(u.roles);
    const markets = resolveComMarkets({ principal: u, action: 'read' });
    const o = await this.sitePlans.overview(u);
    const extras = await this.prices.extras(u, o.clinic as never);
    // Default EG is evaluated against seats — SA-only editors do not inherit EG authorization.
    const dentalMarket = markets.includes('EG') ? 'EG' : (markets[0] ?? null);
    let dental: Awaited<ReturnType<ControlCenterCommercialManagementService['dentalStatus']>>;
    if (!dentalMarket) {
      dental = {
        product: 'DENTAL',
        marketCode: '',
        priceStatus: 'NO_ACTIVE_PRICE',
        reasonCode: 'NO_ACTIVE_PRICE',
        editions: ['LITE', 'PRO', 'CHAIN'],
        activePriceCount: 0,
        configured: false,
        messageEn: 'No authorized commercial market for Dental PlanPrice.',
        messageAr: 'لا توجد سوق تجارية مصرح بها لأسعار باقات طب الأسنان.',
      };
    } else {
      // Overview panel: market already seat-scoped; avoid vertical-only deny on the residual card.
      const configured = this.products.configured('DENTAL');
      let prices: Array<{ marketCode?: string; validFrom?: string; validTo?: string | null }> = [];
      if (configured) {
        try {
          const o = await this.products.overview('DENTAL');
          prices = o.prices ?? [];
        } catch {
          prices = [];
        }
      }
      dental = dentalPlanPriceStatus({ marketCode: dentalMarket, configured, prices });
    }
    let offers: { count: number; pending: number; code?: string } = { count: 0, pending: 0 };
    try {
      const list = await this.offers.list(u);
      const rows = list.offers ?? [];
      offers = {
        count: rows.length,
        pending: rows.filter((r) => r.status === 'PENDING' || r.status === 'DRAFT').length,
      };
    } catch (e) {
      offers = { count: 0, pending: 0, code: (e as { code?: string }).code ?? 'OFFERS_UNAVAILABLE' };
    }
    const proposals = Array.isArray(extras.proposals) ? extras.proposals : [];
    const pendingProposals = proposals.filter((p: { status?: string }) => p.status === 'PENDING');
    const scheduled = proposals.filter((p: { status?: string; effectiveFrom?: string | Date }) => {
      if (p.status !== 'PENDING' && p.status !== 'APPROVED') return false;
      if (!p.effectiveFrom) return false;
      return new Date(p.effectiveFrom).getTime() > Date.now();
    });
    return {
      schema: 'kiorly.commercial-management.overview.v1',
      competingCatalogue: false,
      capabilities: caps,
      allowedMarkets: markets,
      panels: COM_PANELS.map((p) => p.id),
      packages: {
        clinic: o.clinic,
        pharmacy: extras.pharmacy,
        lab: extras.lab,
        dental,
        // Catalogue already knows radiology + nurse on public selection; commercial SoR prices
        // remain unset here (NO_ACTIVE_PRICE residual — never invent Egypt amounts).
        radiology: {
          product: 'RADIOLOGY',
          priceStatus: 'NO_ACTIVE_PRICE',
          reasonCode: 'NO_ACTIVE_PRICE',
          messageEn: 'Radiology PlanPrice not published in Commercial Management — catalogue selection may still list the product.',
        },
        nurse: {
          product: 'NURSE',
          priceStatus: 'NO_ACTIVE_PRICE',
          reasonCode: 'NO_ACTIVE_PRICE',
          messageEn: 'Nursing PlanPrice not published in Commercial Management — catalogue selection may still list the product.',
        },
      },
      proposals: { total: proposals.length, pending: pendingProposals.length, scheduled: scheduled.length },
      offers,
      publicSync: {
        note: 'Public pricing/checkout reads product PlanPrice (CMS text ≠ financial amounts)',
        publicPlansPath: 'GET /api/v1/public/plans',
      },
      deepLinks: {
        plans: '/kiorly-plans',
        approvals: '/control-center/approvals',
        simulator: '/control-center/commercial',
        renewals: '/control-center/renewals',
      },
    };
  }

  async dentalStatus(u: AuthUser, marketCode = 'EG') {
    // Default EG does not imply authorization — assertComResourceAccess evaluates the market.
    denyOrThrow(u, 'read', { market: marketCode, product: 'DENTAL' });
    const configured = this.products.configured('DENTAL');
    let prices: Array<{ marketCode?: string; validFrom?: string; validTo?: string | null }> = [];
    if (configured) {
      try {
        const o = await this.products.overview('DENTAL');
        prices = o.prices ?? [];
      } catch {
        prices = [];
      }
    }
    return dentalPlanPriceStatus({ marketCode, configured, prices });
  }

  async changeHistory(u: AuthUser, q: { product?: string; status?: string; market?: string } = {}) {
    const parsed = parseComProductFilter(q.product);
    if (!parsed.ok) throw badRequest(parsed.code, parsed.message);
    denyOrThrow(u, 'read', { market: q.market, product: parsed.product });
    const markets = resolveComMarkets({
      principal: u,
      action: 'read',
      requestedMarket: q.market,
    });
    if (!markets.length) {
      return [];
    }
    const rows = await this.prices.list(u, { status: q.status, product: parsed.product });
    // Defence in depth: keep only proposals whose market is inside assignment scope.
    if (!Array.isArray(rows)) return rows;
    const allowed = new Set(markets);
    return rows.filter((r: { marketCode?: string }) => {
      const m = String(r.marketCode ?? '').toUpperCase();
      return !m || allowed.has(m);
    });
  }

  /**
   * COM-AT draft create: proxies to existing plan-price propose (maker).
   * Marketplace-only seats are refused here before the domain service runs.
   * Maker-checker / StepUp / audit remain on plan-price-proposals routes.
   */
  async proposeDraft(u: AuthUser, body: unknown) {
    const off = commercialManagementDenial();
    if (off) throw forbidden(off.code, off.message, { key: off.key, scope: off.scope });
    const denied = denyMarketplaceCommercialMutation(u.roles);
    if (denied) throw forbidden(denied.code, denied.message);
    const b = (body && typeof body === 'object' ? body : {}) as {
      marketCode?: string; product?: string; planRef?: string; planKey?: string;
    };
    denyOrThrow(u, 'propose', {
      market: b.marketCode,
      product: b.product,
    });
    return this.prices.propose(u, body);
  }

  lifecycle(u: AuthUser) {
    denyOrThrow(u, 'read');
    return lifecycleCatalogue();
  }

  async packages(u: AuthUser, q: { product?: string; market?: string } = {}) {
    const parsed = q.product ? parseLifecycleProduct(q.product) : { ok: true as const, product: undefined };
    if (!parsed.ok) throw badRequest(parsed.code, parsed.message);
    denyOrThrow(u, 'read', { market: q.market, product: parsed.product });
    const markets = resolveComMarkets({ principal: u, action: 'read', requestedMarket: q.market });
    const market = (q.market ?? markets[0] ?? '').toUpperCase();
    const want = parsed.product;
    const out: Record<string, unknown> = {
      schema: 'kiorly.commercial-management.packages.v1',
      competingCatalogue: false,
      market: market || null,
      allowedMarkets: markets,
    };
    const include = (p: string) => !want || want === p;

    if (include('CLINIC')) {
      try {
        const clinic = await this.sitePlans.call<{ plans: unknown[]; markets: unknown[] }>('GET', '/plans');
        out.clinic = { product: 'CLINIC', status: 'OK', plans: clinic.plans, markets: clinic.markets };
      } catch (e) {
        out.clinic = { product: 'CLINIC', status: 'UNAVAILABLE', code: e instanceof ApiError ? e.code : 'CLINIC_UNAVAILABLE', plans: [] };
      }
    }
    const productDoor = async (kind: 'PHARMACY' | 'LAB' | 'DENTAL') => {
      if (!this.products.configured(kind)) {
        return {
          product: kind,
          status: 'UNAVAILABLE',
          code: kind === 'DENTAL' ? 'NO_ACTIVE_PRICE' : 'PRODUCT_PRICES_NOT_CONFIGURED',
          editions: kind === 'DENTAL' ? ['LITE', 'DENTAL_PRO'] : ['LITE', 'PRO', 'CHAIN'],
          prices: [],
        };
      }
      try {
        const o = await this.products.overview(kind);
        const prices = (o.prices ?? []).filter((p) => !market || p.marketCode === market);
        return { product: kind, status: 'OK', editions: o.editions, prices, organisations: o.organisations };
      } catch (e) {
        return { product: kind, status: 'UNAVAILABLE', code: e instanceof ApiError ? e.code : 'PRODUCT_UNAVAILABLE', editions: [], prices: [] };
      }
    };
    if (include('PHARMACY')) out.pharmacy = await productDoor('PHARMACY');
    if (include('LAB')) out.lab = await productDoor('LAB');
    if (include('DENTAL')) {
      const dental = await productDoor('DENTAL');
      const prices = Array.isArray((dental as { prices?: unknown[] }).prices) ? (dental as { prices: Array<{ marketCode?: string; validFrom?: string; validTo?: string | null }> }).prices : [];
      out.dental = {
        ...dental,
        ...dentalPlanPriceStatus({
          marketCode: market || 'EG',
          configured: this.products.configured('DENTAL'),
          prices,
        }),
      };
    }
    if (include('RADIOLOGY')) {
      out.radiology = residualUnavailable('RADIOLOGY', 'list', 'Radiology has no signed plans-admin door; PlanPrice stays UNAVAILABLE — never invent amounts.');
    }
    if (include('NURSE')) {
      out.nurse = residualUnavailable('NURSE', 'list', 'Nursing has no signed plan-admin door; PlanPrice stays UNAVAILABLE — never invent amounts.');
    }
    return out;
  }

  async entitlements(u: AuthUser, q: { product?: string; market?: string; planRef?: string } = {}) {
    const parsed = parseLifecycleProduct(q.product ?? 'CLINIC');
    if (!parsed.ok) throw badRequest(parsed.code, parsed.message);
    denyOrThrow(u, 'read', { market: q.market, product: parsed.product });
    if (parsed.product !== 'CLINIC') {
      return residualUnavailable(parsed.product, 'configureEntitlements', 'Entitlement matrices for this vertical are product-owned; no signed write door.');
    }
    try {
      const clinic = await this.sitePlans.call<{ plans: Array<{ id: string; key: string; entitlements?: unknown }> }>('GET', '/plans');
      const plans = q.planRef ? clinic.plans.filter((p) => p.id === q.planRef || p.key === q.planRef) : clinic.plans;
      return {
        product: 'CLINIC',
        writable: true,
        residual: 'Write uses the signed Clinic entitlements door and fails closed when that door is not deployed.',
        plans: plans.map((p) => ({ id: p.id, key: p.key, entitlements: p.entitlements ?? [] })),
      };
    } catch (e) {
      throw unavailable('CLINIC_UNAVAILABLE', e instanceof ApiError ? e.message : 'Clinic plans unavailable');
    }
  }

  async packageAction(u: AuthUser, body: unknown) {
    const off = commercialManagementDenial();
    if (off) throw forbidden(off.code, off.message, { key: off.key, scope: off.scope });
    const denied = denyMarketplaceCommercialMutation(u.roles);
    if (denied) throw forbidden(denied.code, denied.message);
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    const verbP = parsePackageVerb(b.verb);
    if (!verbP.ok) throw badRequest(verbP.code, verbP.message);
    const prodP = parseLifecycleProduct(b.product);
    if (!prodP.ok) throw badRequest(prodP.code, prodP.message);
    const verb = verbP.verb;
    const product = prodP.product;
    const market = typeof b.marketCode === 'string' ? b.marketCode : typeof b.market === 'string' ? b.market : undefined;
    const writeVerbs: LifecycleVerb[] = ['create', 'edit', 'clone', 'configureEntitlements', 'hide', 'pauseNewSales', 'resume', 'retire', 'archive', 'restore', 'approve', 'activate'];
    denyOrThrow(u, writeVerbs.includes(verb) && verb !== 'approve' && verb !== 'activate' ? 'propose' : verb === 'approve' || verb === 'activate' ? 'approve' : 'read', {
      market,
      product,
    });

    if (verb === 'create' || verb === 'clone' || verb === 'configureEntitlements') {
      if (product !== 'CLINIC') {
        throw unavailable('DOMAIN_COMMAND_UNAVAILABLE', `${product} ${verb} is not exposed on a signed product door; nothing was changed.`, { product, verb, faked: false });
      }
      if (!canMutatePackageMetadata(u.roles)) {
        throw forbidden('FORBIDDEN_ROLE', 'Package metadata changes need a Business commercial admin');
      }
      if (verb === 'create') return this.sitePlans.createClinicPlan(u, b);
      const planRef = typeof b.planRef === 'string' ? b.planRef : typeof b.planId === 'string' ? b.planId : '';
      if (!planRef) throw badRequest('INVALID_PLAN', 'planRef is required');
      if (verb === 'clone') return this.sitePlans.cloneClinicPlan(u, planRef, b);
      return this.sitePlans.replaceClinicEntitlements(u, planRef, b);
    }
    if (verb === 'approve' || verb === 'activate') {
      throw badRequest('STEP_UP_ROUTE_REQUIRED', 'Independent approve/activate uses POST …/proposals/:id/approve (StepUp + two-person). packages/actions does not publish prices.', { product, verb, next: 'POST admin/internal/control-center/commercial-management/proposals/:id/approve' });
    }
    if (product === 'RADIOLOGY' || product === 'NURSE') {
      throw unavailable('UNAVAILABLE', `${product} has no signed plans-admin door; ${verb} stays fail-closed.`, { product, verb, faked: false });
    }
    if (product === 'DENTAL' && ['edit', 'hide', 'pauseNewSales', 'resume', 'retire', 'archive', 'restore'].includes(verb)) {
      throw unavailable('UNAVAILABLE', 'Dental package metadata writes are not on the signed plans door; prices still go through proposals.', { product, verb, faked: false });
    }

    if (verb === 'validate') {
      const input = this.planInputs.parsePriceInput(b);
      return { ok: true, verb, input: { ...input, validFrom: input.validFrom?.toISOString() ?? null } };
    }
    if (verb === 'simulate') {
      const preview = this.planInputs.canProposePlanPrice(u) ? await this.prices.preview(u, b) : null;
      const sim = simulateCommercial({
        currency: typeof b.currency === 'string' ? b.currency : undefined,
        saas: { planPriceMinor: undefined, interval: typeof b.interval === 'string' && b.interval.toUpperCase() === 'ANNUAL' ? 'ANNUAL' : 'MONTHLY' },
      });
      return { verb, preview, simulation: sim, mode: 'SIMULATED', writes: false };
    }
    if (verb === 'version' || verb === 'schedule') {
      return this.prices.propose(u, b);
    }
    if (!canMutatePackageMetadata(u.roles) && ['edit', 'hide', 'pauseNewSales', 'resume', 'retire', 'archive', 'restore'].includes(verb)) {
      throw forbidden('FORBIDDEN_ROLE', 'Package metadata changes need a Business commercial admin');
    }

    const planRef = typeof b.planRef === 'string' ? b.planRef : typeof b.planId === 'string' ? b.planId : '';
    if (product === 'CLINIC') {
      if (!planRef) throw badRequest('INVALID_PLAN', 'planRef is required');
      if (verb === 'edit') {
        const patch: Record<string, unknown> = {};
        for (const k of ['nameEn', 'nameAr', 'isPublic', 'sortOrder']) if (b[k] !== undefined) patch[k] = b[k];
        return this.sitePlans.patchClinicPlan(u, planRef, patch);
      }
      if (verb === 'hide' || verb === 'pauseNewSales' || verb === 'retire' || verb === 'archive') {
        const r = await this.sitePlans.patchClinicPlan(u, planRef, clinicPausePatch(verb));
        return { ...((r && typeof r === 'object') ? r as object : { result: r }), verb, pauseDoesNotInterruptSubscribers: true, existingSubscribers: 'untouched' };
      }
      if (verb === 'resume' || verb === 'restore') {
        const r = await this.sitePlans.patchClinicPlan(u, planRef, clinicResumePatch(verb));
        return { ...((r && typeof r === 'object') ? r as object : { result: r }), verb, existingSubscribers: 'untouched' };
      }
    }

    if (product === 'PHARMACY' || product === 'LAB') {
      if (!['hide', 'pauseNewSales', 'resume', 'restore', 'retire', 'archive', 'edit'].includes(verb)) {
        throw unavailable('DOMAIN_COMMAND_UNAVAILABLE', `${product} ${verb} is not a signed product command`, { product, verb });
      }
      const module = product === 'PHARMACY' ? 'pharmacy' : 'lab';
      const cur = await this.sitePlans.content();
      const cfg = JSON.parse(JSON.stringify(cur.config)) as { pharmacy: { plans: Array<{ id: string; visible: boolean; name: { en: string; ar: string } }> }; lab: { plans: Array<{ id: string; visible: boolean; name: { en: string; ar: string } }> } };
      const planId = (planRef || '').toLowerCase();
      const plan = cfg[module].plans.find((p) => p.id === planId);
      if (!plan) throw badRequest('PLAN_NOT_FOUND', 'That edition is not in the site content');
      if (verb === 'edit') {
        if (typeof b.nameEn === 'string') plan.name.en = b.nameEn;
        if (typeof b.nameAr === 'string') plan.name.ar = b.nameAr;
      } else if (verb === 'hide' || verb === 'pauseNewSales' || verb === 'retire' || verb === 'archive') {
        plan.visible = false;
      } else {
        plan.visible = true;
      }
      const saved = await this.sitePlans.saveContent(u, { version: cur.version, config: cfg });
      return { verb, product, planId, visible: plan.visible, content: saved, pauseDoesNotInterruptSubscribers: true, existingSubscribers: 'untouched' };
    }

    throw unavailable('DOMAIN_COMMAND_UNAVAILABLE', `${product} ${verb} has no signed domain command`, { product, verb, faked: false });
  }

  async priceValidate(u: AuthUser, body: unknown) {
    const denied = denyMarketplaceCommercialMutation(u.roles);
    if (denied) throw forbidden(denied.code, denied.message);
    denyOrThrow(u, 'propose', {
      market: (body as { marketCode?: string })?.marketCode,
      product: (body as { product?: string })?.product,
    });
    const input = this.planInputs.parsePriceInput(body);
    return { ok: true, input: { ...input, validFrom: input.validFrom?.toISOString() ?? null } };
  }

  async priceSimulate(u: AuthUser, body: unknown) {
    const b = (body && typeof body === 'object' ? body : {}) as Record<string, unknown>;
    denyOrThrow(u, 'read', { market: typeof b.marketCode === 'string' ? b.marketCode : undefined, product: typeof b.product === 'string' ? b.product : undefined });
    const preview = b.product && this.planInputs.canProposePlanPrice(u) ? await this.prices.preview(u, body) : null;
    const simulation = simulateCommercial({
      currency: typeof b.currency === 'string' ? b.currency : undefined,
      saas: typeof b.saas === 'object' && b.saas ? (b.saas as never) : undefined,
      marketplace: typeof b.marketplace === 'object' && b.marketplace ? (b.marketplace as never) : undefined,
    });
    return { preview, simulation, mode: 'SIMULATED', writes: false };
  }

  async decideProposal(u: AuthUser, id: string, action: 'approve' | 'reject' | 'withdraw', note?: unknown) {
    const off = commercialManagementDenial();
    if (off) throw forbidden(off.code, off.message, { key: off.key, scope: off.scope });
    if (action !== 'approve' && action !== 'reject') {
      const denied = denyMarketplaceCommercialMutation(u.roles);
      if (denied) throw forbidden(denied.code, denied.message);
    }
    denyOrThrow(u, action === 'withdraw' ? 'propose' : 'approve');
    const scope = await this.prices.proposalScope(u, id);
    denyOrThrow(u, action === 'withdraw' ? 'propose' : 'approve', { market: scope.marketCode, product: scope.product });
    if (action === 'withdraw') return this.prices.withdraw(u, id);
    if (action === 'reject') return this.prices.reject(u, id, note);
    return this.prices.approve(u, id, note);
  }

  async listOffers(u: AuthUser, q: { market?: string } = {}) {
    denyOrThrow(u, 'read', { market: q.market });
    return this.offers.list(u);
  }

  async offerValidate(u: AuthUser, body: unknown) {
    const denied = denyMarketplaceCommercialMutation(u.roles);
    if (denied) throw forbidden(denied.code, denied.message);
    denyOrThrow(u, 'propose');
    const p = this.planInputs.parseOfferInput(body);
    if (!p.ok) throw badRequest('INVALID_OFFER', 'The offer is not valid', { errors: p.errors });
    return { ok: true, value: p.value };
  }

  async offerDraft(u: AuthUser, body: unknown) {
    const denied = denyMarketplaceCommercialMutation(u.roles);
    if (denied) throw forbidden(denied.code, denied.message);
    const b = (body && typeof body === 'object' ? body : {}) as { scope?: { countries?: string[]; sectors?: string[] } };
    denyOrThrow(u, 'propose', { market: b.scope?.countries?.[0], product: b.scope?.sectors?.[0]?.toUpperCase() });
    return this.offers.create(u, body);
  }

  async offerEdit(u: AuthUser, id: string, body: unknown) {
    const denied = denyMarketplaceCommercialMutation(u.roles);
    if (denied) throw forbidden(denied.code, denied.message);
    denyOrThrow(u, 'propose');
    const list = await this.offers.list(u);
    const o = (list.offers ?? []).find((x: { id: string }) => x.id === id) as { scope?: { countries?: string[]; sectors?: string[] } } | undefined;
    denyOrThrow(u, 'propose', { market: o?.scope?.countries?.[0], product: o?.scope?.sectors?.[0]?.toUpperCase() });
    return this.offers.edit(u, id, body);
  }

  async offerPreview(u: AuthUser, idOrBody: string | unknown, market?: string) {
    denyOrThrow(u, 'read', { market });
    return this.offers.preview(u, idOrBody, await this.sitePlans.publicPlans(market));
  }

  async offerVerb(u: AuthUser, id: string, verb: string, body?: { note?: unknown }) {
    const approve = verb === 'approve' || verb === 'activate' || verb === 'pause' || verb === 'reject';
    const action = approve ? 'approve' : verb === 'expire' ? 'read' : 'propose';
    if (action === 'propose') {
      const denied = denyMarketplaceCommercialMutation(u.roles);
      if (denied) throw forbidden(denied.code, denied.message);
    }
    denyOrThrow(u, action);
    const list = await this.offers.list(u);
    const found = (list.offers ?? []).find((x: { id: string }) => x.id === id) as { scope?: { countries?: string[]; sectors?: string[] } } | undefined;
    denyOrThrow(u, action, { market: found?.scope?.countries?.[0], product: found?.scope?.sectors?.[0]?.toUpperCase() });
    if (verb === 'submit' || verb === 'schedule') return this.offers.submit(u, id);
    if (verb === 'withdraw') return this.offers.withdraw(u, id);
    if (verb === 'approve' || verb === 'activate') return this.offers.approve(u, id, body?.note);
    if (verb === 'reject') return this.offers.reject(u, id, body?.note);
    if (verb === 'pause') return this.offers.rollback(u, id, typeof body?.note === 'string' && body.note.trim() ? body.note : 'pause new sales');
    if (verb === 'expire') {
      const o = (list.offers ?? []).find((x: { id: string }) => x.id === id) as { status?: string; effectiveTo?: string | null } | undefined;
      if (!o) throw badRequest('OFFER_NOT_FOUND', 'No such offer');
      if (o.status === 'PUBLISHED' && o.effectiveTo && Date.parse(o.effectiveTo) <= Date.now()) {
        return { id, status: o.status, expired: true, live: false, existingSubscriptions: 'untouched' };
      }
      if (o.status === 'PUBLISHED') {
        throw badRequest('EXPIRE_VIA_EFFECTIVE_TO', 'A still-live offer expires at effectiveTo or is paused (rollback). Nothing was changed.');
      }
      return { id, status: o.status, expired: o.status !== 'PUBLISHED', live: false };
    }
    throw badRequest('INVALID_VERB', 'Unknown offer verb');
  }

  async eligibility(u: AuthUser, body: unknown) {
    const clean = stripClientPriceAuthority(body);
    const market = typeof clean.market === 'string' ? clean.market : typeof clean.country === 'string' ? clean.country : undefined;
    const product = typeof clean.product === 'string' ? clean.product : undefined;
    denyOrThrow(u, 'read', { market, product: product?.toUpperCase() });
    const catalog = await this.sitePlans.publicPlans(market);
    const plan = String(clean.plan ?? '');
    const period = clean.period === 'annual' || clean.cadence === 'annual' ? 'annual' as const : 'monthly' as const;
    const mod = catalog.modules.find((m) => m.id === String(product ?? '').toLowerCase());
    const pub = mod?.plans.find((p) => p.id === plan);
    const price = pub?.prices.find((p) => (period === 'annual' ? p.interval === 'ANNUAL' : p.interval === 'MONTHLY'));
    if (!price) {
      return {
        ...evaluateEligibility([], {
          market: String(market ?? ''), product: String(product ?? ''), plan, period, currency: String(clean.currency ?? catalog.market?.currency ?? ''), amountMinor: 0,
        }, { bestOffer: this.planInputs.bestOffer as never }),
        priceStatus: pub?.priceStatus ?? 'UNAVAILABLE',
        amountMinor: null,
        note: 'No in-force PlanPrice on the public catalogue; amount is not invented.',
      };
    }
    const amountMinor = Math.round(Number(price.amount) * 100);
    const live = catalog.offers ?? [];
    return {
      ...evaluateEligibility(live as never, {
        market: String(market ?? catalog.market?.code ?? ''),
        product: String(product ?? ''),
        plan,
        period,
        currency: price.currency,
        channel: typeof clean.channel === 'string' ? clean.channel : null,
        amountMinor,
      }, { bestOffer: this.planInputs.bestOffer as never }),
      catalogRevision: catalog.catalogRevision,
      amountMinor,
      currency: price.currency,
      priceAuthority: 'public-plans',
    };
  }

  async checkoutAuthority(u: AuthUser, market?: string) {
    denyOrThrow(u, 'read', { market });
    const catalog = await this.sitePlans.publicPlans(market);
    return {
      schema: 'kiorly.commercial-management.checkout-authority.v1',
      catalogRevision: catalog.catalogRevision,
      expiresAt: catalog.expiresAt,
      market: catalog.market,
      modules: catalog.modules.map((m) => ({
        id: m.id,
        status: m.status,
        plans: m.plans.map((p) => ({ id: p.id, priceStatus: p.priceStatus, prices: p.prices })),
      })),
      offers: catalog.offers ?? [],
      ...checkoutAuthorityNote(),
    };
  }

  async checkoutQuote(u: AuthUser, body: unknown) {
    const clean = stripClientPriceAuthority(body);
    const selection = (clean.selection ?? clean) as Record<string, unknown>;
    denyOrThrow(u, 'read', {
      market: typeof selection.country === 'string' ? selection.country : undefined,
      product: typeof selection.product === 'string' ? String(selection.product).toUpperCase() : undefined,
    });
    const catalog = await this.sitePlans.publicPlans(typeof selection.country === 'string' ? selection.country : undefined);
    const resolved = this.commercial.resolveCommercial(selection, catalog, new Date());
    return {
      ...resolved,
      catalogRevision: catalog.catalogRevision,
      clientAmountIgnored: true,
      ...checkoutAuthorityNote(),
    };
  }

  async subscriptionTransition(u: AuthUser, body: unknown) {
    const clean = stripClientPriceAuthority(body);
    const intent = String(clean.intent ?? clean.transition ?? '').toLowerCase();
    const product = String(clean.product ?? '').toUpperCase();
    const market = typeof clean.market === 'string' ? clean.market : typeof clean.country === 'string' ? clean.country : undefined;
    const denied = denyMarketplaceCommercialMutation(u.roles);
    if (denied) throw forbidden(denied.code, denied.message);
    denyOrThrow(u, 'propose', { market, product });
    if (!['trial', 'renewal', 'subscription'].includes(intent)) {
      throw badRequest('INVALID_TRANSITION', 'intent must be trial, renewal or subscription');
    }
    // Recalculate against the live catalogue when a selection is present — never trust a Control Center row as the subscription SoR.
    let resolution: unknown = null;
    if (clean.selection || clean.catalogRevision) {
      const catalog = await this.sitePlans.publicPlans(market);
      resolution = this.commercial.resolveCommercial(clean.selection ?? clean, catalog, new Date());
    }
    throw unavailable(
      'UNAVAILABLE',
      `${intent} transitions are owned by the product Commerce Kernel. Marketplace has a signed billing-subscriptions READ door only; no mutation was applied and no Control Center row was written as the subscription SoR.`,
      { intent, product, market, resolution, faked: false, domainCommand: 'PRODUCT_SUBSCRIPTION_MUTATION_UNAVAILABLE' },
    );
  }
}
