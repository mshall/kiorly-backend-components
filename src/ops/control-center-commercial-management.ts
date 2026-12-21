/**
 * Workstream C — Business Commercial Management Center (COM-01..15).
 * Pure catalogue + capability helpers. Reuses site-plans / plan-price-proposals /
 * offers / commercial-simulate — never a competing catalogue or ledger.
 */

export const COM_ENABLE_ENV = 'CONTROL_CENTER_COMMERCIAL_MANAGEMENT_ENABLED';

/** OFF by default (ADR-023 / R10-25): only explicit true / 1 / on enables. Missing env must not activate COM. */
export function commercialManagementEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env[COM_ENABLE_ENV] ?? '').trim().toLowerCase();
  return v === 'true' || v === '1' || v === 'on';
}

export function commercialManagementDenial(env: NodeJS.ProcessEnv = process.env): {
  code: 'FEATURE_DISABLED'; key: string; scope: 'env'; message: string;
} | null {
  if (commercialManagementEnabled(env)) return null;
  return {
    code: 'FEATURE_DISABLED',
    key: COM_ENABLE_ENV,
    scope: 'env',
    message: `Commercial Management Center is off (set ${COM_ENABLE_ENV}=true to enable)`,
  };
}

const BREAK_GLASS = ['platform_owner', 'super_admin'] as const;

/** Business commercial readers (marketplace product supers are excluded). */
export const COM_READ_ROLES: readonly string[] = [
  ...BREAK_GLASS,
  'business_super_admin',
  'ops_admin',
  'finance',
  'marketing',
  'pricing_publisher',
  'kiorly_admin',
  'kiorly_ops',
  'kiorly_finance',
  'kiorly_marketing',
];

/** Propose / draft commercial changes (maker). Approve stays on existing plan-price / offers routes. */
export const COM_WRITE_ROLES: readonly string[] = [
  ...BREAK_GLASS,
  'business_super_admin',
  'ops_admin',
  'marketing',
  'pricing_publisher',
  'kiorly_admin',
  'kiorly_marketing',
];

/** Independent approve / activate / pause of published prices and offers (two-person + StepUp on the route). */
export const COM_APPROVE_ROLES: readonly string[] = [
  ...BREAK_GLASS,
  'pricing_publisher',
];

export type ComPanelId =
  | 'overview'
  | 'products'
  | 'entitlements'
  | 'pricing'
  | 'billingCycles'
  | 'discounts'
  | 'trials'
  | 'subscriptions'
  | 'enterpriseContracts'
  | 'simulator'
  | 'scheduledChanges'
  | 'approvals'
  | 'analytics'
  | 'changeHistory'
  | 'dentalPlanPrice';

export type ComPanel = {
  id: ComPanelId;
  comId: string;
  titleEn: string;
  titleAr: string;
  /** Existing API / SPA surfaces this panel reuses (no second SoR). */
  binds: string[];
  opsPath?: string;
};

/** COM-01..15 panel catalogue — order is stable for nav + tests. */
export const COM_PANELS: readonly ComPanel[] = [
  {
    id: 'overview',
    comId: 'COM-01',
    titleEn: 'Overview',
    titleAr: 'نظرة عامة',
    binds: ['GET admin/kiorly-plans', 'GET admin/kiorly-offers', 'GET admin/internal/control-center/commercial-management/overview'],
  },
  {
    id: 'products',
    comId: 'COM-02',
    titleEn: 'Products / Packages',
    titleAr: 'المنتجات والحزم',
    binds: ['GET admin/kiorly-plans', 'PATCH admin/kiorly-plans/clinic/:planId', 'POST admin/internal/control-center/commercial-management/packages/actions'],
    opsPath: '/kiorly-plans',
  },
  {
    id: 'entitlements',
    comId: 'COM-03',
    titleEn: 'Plan Features / Entitlements',
    titleAr: 'ميزات الخطط والاستحقاقات',
    binds: ['GET admin/kiorly-plans (clinic.entitlements allow-list)', 'PUT admin/kiorly-plans/content'],
    opsPath: '/kiorly-plans',
  },
  {
    id: 'pricing',
    comId: 'COM-04',
    titleEn: 'Pricing',
    titleAr: 'التسعير',
    binds: ['POST admin/kiorly-plans/proposals', 'POST admin/kiorly-plans/prices/preview'],
    opsPath: '/kiorly-plans',
  },
  {
    id: 'billingCycles',
    comId: 'COM-05',
    titleEn: 'Billing Cycles',
    titleAr: 'دورات الفوترة',
    binds: ['MONTHLY|ANNUAL on PlanPrice proposals (product SoR)'],
    opsPath: '/kiorly-plans',
  },
  {
    id: 'discounts',
    comId: 'COM-06',
    titleEn: 'Discounts / Promotions',
    titleAr: 'الخصومات والعروض',
    binds: ['admin/kiorly-offers (maker-checker; never mutates PlanPrice)'],
    opsPath: '/kiorly-plans',
  },
  {
    id: 'trials',
    comId: 'COM-07',
    titleEn: 'Trials',
    titleAr: 'التجارب',
    binds: ['commercial-simulate saas.trialDays (SIMULATED)', 'product subscription SoR'],
    opsPath: '/control-center/commercial',
  },
  {
    id: 'subscriptions',
    comId: 'COM-08',
    titleEn: 'Subscriptions',
    titleAr: 'الاشتراكات',
    binds: ['product subscription engines via plan-price publish', 'CS renewals (ops)'],
    opsPath: '/control-center/renewals',
  },
  {
    id: 'enterpriseContracts',
    comId: 'COM-09',
    titleEn: 'Custom Enterprise Contracts',
    titleAr: 'عقود المؤسسات',
    binds: ['quoteOnly / QUOTE priceStatus on Clinic plans', 'offers scope'],
    opsPath: '/kiorly-plans',
  },
  {
    id: 'simulator',
    comId: 'COM-10',
    titleEn: 'Simulator',
    titleAr: 'المحاكي',
    binds: ['POST admin/internal/control-center/commercial-simulate'],
    opsPath: '/control-center/commercial',
  },
  {
    id: 'scheduledChanges',
    comId: 'COM-11',
    titleEn: 'Scheduled Changes',
    titleAr: 'التغييرات المجدولة',
    binds: ['KiorlyPlanPriceProposal.effectiveFrom', 'PlanPrice.validFrom'],
    opsPath: '/kiorly-plans',
  },
  {
    id: 'approvals',
    comId: 'COM-12',
    titleEn: 'Approvals',
    titleAr: 'الموافقات',
    binds: ['approvals-inbox plan price proposals', 'POST …/proposals/:id/approve|reject (+ StepUp)'],
    opsPath: '/control-center/approvals',
  },
  {
    id: 'analytics',
    comId: 'COM-13',
    titleEn: 'Analytics',
    titleAr: 'التحليلات',
    binds: ['commercial-simulate ecosystem', 'executive subscription KPIs (estimated)'],
    opsPath: '/executive',
  },
  {
    id: 'changeHistory',
    comId: 'COM-14',
    titleEn: 'Change History',
    titleAr: 'سجل التغييرات',
    binds: ['GET admin/kiorly-plans/proposals (append-only)', 'audit kiorly.plans.price_*'],
    opsPath: '/kiorly-plans',
  },
  {
    id: 'dentalPlanPrice',
    comId: 'COM-15',
    titleEn: 'Dental PlanPrice',
    titleAr: 'أسعار باقات طب الأسنان',
    binds: [
      'Signed Dental GET/POST /api/v1/marketplace/v1/plans[+ /prices] (KIORLY_PLANS_ADMIN HMAC)',
      'Maker-checker via admin/kiorly-plans/proposals (product=DENTAL, editions LITE|DENTAL_PRO)',
      'NO_ACTIVE_PRICE until founder publishes amounts (FA-11 Egypt production prices)',
    ],
  },
] as const;

export type DentalPriceStatus = {
  product: 'DENTAL';
  marketCode: string;
  /** Authoritative residual until founder publishes real amounts — never invent Egypt prices. */
  priceStatus: 'NO_ACTIVE_PRICE' | 'SET';
  reasonCode: 'NO_ACTIVE_PRICE' | 'ACTIVE_PRICE';
  editions: string[];
  activePriceCount: number;
  configured: boolean;
  messageEn: string;
  messageAr: string;
};

export function dentalPlanPriceStatus(input: {
  marketCode?: string;
  configured: boolean;
  prices?: ReadonlyArray<{ marketCode?: string; validFrom?: string; validTo?: string | null }>;
  now?: Date;
}): DentalPriceStatus {
  const marketCode = (input.marketCode ?? 'EG').toUpperCase();
  const now = input.now ?? new Date();
  const editions = ['LITE', 'DENTAL_PRO'];
  const active = (input.prices ?? []).filter((p) => {
    if (p.marketCode && p.marketCode.toUpperCase() !== marketCode) return false;
    if (!p.validFrom) return false;
    const from = new Date(p.validFrom);
    if (Number.isNaN(from.getTime()) || from > now) return false;
    if (p.validTo) {
      const to = new Date(p.validTo);
      if (!Number.isNaN(to.getTime()) && to <= now) return false;
    }
    return true;
  });
  if (active.length === 0) {
    return {
      product: 'DENTAL',
      marketCode,
      priceStatus: 'NO_ACTIVE_PRICE',
      reasonCode: 'NO_ACTIVE_PRICE',
      editions,
      activePriceCount: 0,
      configured: input.configured,
      messageEn: 'No active Dental PlanPrice. Leave NO_ACTIVE_PRICE until the founder publishes amounts — do not invent Egypt prices.',
      messageAr: 'لا يوجد سعر نشط لباقات طب الأسنان. اترك الحالة NO_ACTIVE_PRICE حتى ينشر المؤسس المبالغ — لا تخترع أسعار مصر.',
    };
  }
  return {
    product: 'DENTAL',
    marketCode,
    priceStatus: 'SET',
    reasonCode: 'ACTIVE_PRICE',
    editions,
    activePriceCount: active.length,
    configured: input.configured,
    messageEn: `${active.length} active Dental PlanPrice row(s) in ${marketCode}.`,
    messageAr: `${active.length} سعر(أسعار) نشط لطب الأسنان في ${marketCode}.`,
  };
}

/** Marketplace product supers must not mutate Business commercial writers. */
export function denyMarketplaceCommercialMutation(roles: readonly string[]): {
  code: 'FORBIDDEN_WORKSPACE'; message: string;
} | null {
  const hasMarketplace = roles.includes('marketplace_super_admin');
  const hasBusinessOrBreakGlass = roles.some((r) =>
    (BREAK_GLASS as readonly string[]).includes(r) ||
    r === 'business_super_admin' ||
    r === 'ops_admin' ||
    r === 'marketing' ||
    r === 'pricing_publisher' ||
    r === 'kiorly_admin' ||
    r === 'kiorly_marketing',
  );
  if (hasMarketplace && !hasBusinessOrBreakGlass) {
    return {
      code: 'FORBIDDEN_WORKSPACE',
      message: 'Marketplace seats cannot mutate Business Commercial Management (COM write denied)',
    };
  }
  return null;
}

export function comCapabilities(roles: readonly string[]) {
  const read = roles.some((r) => COM_READ_ROLES.includes(r));
  const writeDenied = denyMarketplaceCommercialMutation(roles);
  const write = !writeDenied && roles.some((r) => COM_WRITE_ROLES.includes(r));
  return {
    canRead: read,
    canPropose: write,
    canApprove: roles.some((r) => r === 'super_admin' || r === 'platform_owner' || r === 'pricing_publisher'),
    marketplaceMutationDenied: writeDenied !== null,
  };
}
