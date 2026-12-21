/**
 * Internal back-office roles (founder request 3 Dec 2026; Control Center scopes 13 Dec 2026): one role per department and per brand, each landing on its own dashboard in the ops console.
 * ONE table for the guard, the dashboards API, the console (apps/ops/src/lib/roleAccess.ts mirrors it) and the role-matrix test (test/internal-roles.int.spec.ts),
 * so they cannot drift: the test fails when the console table, the snapshot in Docs/INTERNAL_ROLES.md or the live route table disagree with this file.
 *
 *   brand         Wire key for host-family / staff-directory rows (NX-CC-BRAND-KIORX-ALIAS):
 *                 `marketplace` = Marketplace Control Center host family (legacy key — not the patient product brand);
 *                 `kiorly` = Kiorly for Business host family.
 *                 Prefer productScope for authorization. Prefer brandProductLabel() / normalizeBrandKey() for UI and query params.
 *   productScope  Control Center workspace: global | marketplace | business (authorization; host edition is presentation only)
 *   scoped        DENY BY DEFAULT: the token reaches only the routes listed in `allow` (the list REPLACES `@Roles` for it, like the Kiorly roles of ADR-062).
 *                 Broad roles (platform_owner, marketplace_super_admin, business_super_admin, legacy super_admin, ops_admin, finance, support, growth_admin) keep `@Roles` behaviour.
 *   dashboards    what the role may open under GET admin/internal/dashboards/:key. platform_owner / legacy super_admin open all for both brands.
 *
 * Kiorly for Business roles never mix with marketplace-family roles in one sign-in (FORBIDDEN_MIXED_ROLES, ADR-062), so every kiorly_* department role belongs to the Business family.
 * No dashboard returns patient identifiers; support lookups are masked and audited, and every dashboard view is audited.
 *
 * Control Center top roles (13 Dec 2026): marketplace_super_admin, business_super_admin, platform_owner (break-glass). Legacy `super_admin` is a compatibility alias of platform_owner.
 */
export type Brand = 'marketplace' | 'kiorly';

/**
 * NX-CC-BRAND-KIORX-ALIAS (Control Center §37 naming closure).
 * Owner: Control Center Workstream I. Consumers: dashboard ?brand=, HR staff directory brand column,
 * ops ROLE_BRAND / edition hosts, Docs/INTERNAL_ROLES.md matrix.
 * Removal: after staff-directory rows + Passport seeds + ops hosts migrate to productScope-only keys
 * and no client still sends `brand=marketplace` (tracked in CONTROL_CENTER.md naming section).
 */
export const BRAND_WIRE_ALIASES = {
  /** Canonical product labels → legacy wire Brand keys. */
  marketplace: 'marketplace',
  business: 'kiorly',
} as const satisfies Record<string, Brand>;

/** Map UI / query aliases (`marketplace`|`business`|legacy wire) onto the Brand wire key. */
export function normalizeBrandKey(input: unknown): Brand | undefined {
  if (typeof input !== 'string') return undefined;
  const s = input.trim().toLowerCase();
  if (s === 'marketplace') return 'marketplace';
  if (s === 'kiorly' || s === 'business' || s === BRAND_WIRE_ALIASES.business) return 'kiorly';
  return undefined;
}

/** Human product label for Control Center UI chips (never show legacy "marketplace" to operators). */
export function brandProductLabel(brand: Brand): 'Marketplace' | 'Business' {
  return brand === 'kiorly' ? 'Business' : 'Marketplace';
}
export type ProductScope = 'global' | 'marketplace' | 'business';
export type Department = 'super' | 'operations' | 'marketing' | 'sales' | 'finance' | 'legal' | 'hr' | 'support' | 'growth';
export const DASHBOARDS = ['operations', 'marketing', 'sales', 'finance', 'legal', 'hr', 'support', 'access-review'] as const;
export type DashboardKey = (typeof DASHBOARDS)[number];
export type Method = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
export interface AllowRoute { m: Method; path: string; pending?: boolean }

export interface InternalRole {
  role: string;
  brand: Brand;
  productScope: ProductScope;
  department: Department;
  scoped: boolean;
  dashboards: readonly DashboardKey[];
  stepUp?: boolean;
  allow: readonly AllowRoute[];
  /** Legacy alias retired after account migration; still accepted. */
  deprecated?: boolean;
}

const g = (path: string, pending = false): AllowRoute => ({ m: 'GET', path, ...(pending ? { pending } : {}) });
const p = (path: string, pending = false): AllowRoute => ({ m: 'POST', path, ...(pending ? { pending } : {}) });
const patch = (path: string, pending = false): AllowRoute => ({ m: 'PATCH', path, ...(pending ? { pending } : {}) });

/** ENT-03/04 Unified Reporting Center + Secure Export (domain ABAC in service; flag OFF by default). */
const CC_REPORTING_READ: readonly AllowRoute[] = [
  g('admin/internal/control-center/reporting/catalogue'),
  g('admin/internal/control-center/reporting/run'),
  g('admin/internal/control-center/reporting/saved'),
  g('admin/internal/control-center/reporting/schedules'),
  g('admin/internal/control-center/reporting/exports'),
  g('admin/internal/control-center/reporting/exports/:id/download'),
];
const CC_REPORTING_WRITE: readonly AllowRoute[] = [
  p('admin/internal/control-center/reporting/saved'),
  p('admin/internal/control-center/reporting/schedules'),
  p('admin/internal/control-center/reporting/exports'),
  p('admin/internal/control-center/reporting/exports/:id/approve'),
  p('admin/internal/control-center/reporting/exports/:id/revoke'),
];

/** WS4 CLOSE-028..036 enterprise ops (per-domain env flags + service ABAC; writes re-check emergency switches). */
const CC_ENTERPRISE_OPS_READ: readonly AllowRoute[] = [
  g('admin/internal/control-center/enterprise-ops/governed-actions/catalogue'),
  g('admin/internal/control-center/enterprise-ops/governed-actions'),
  g('admin/internal/control-center/enterprise-ops/governed-actions/:id'),
  g('admin/internal/control-center/enterprise-ops/registry/overview'),
  g('admin/internal/control-center/enterprise-ops/registry/records'),
  g('admin/internal/control-center/enterprise-ops/patient-accounts/lookup'),
  g('admin/internal/control-center/enterprise-ops/support/queues'),
  g('admin/internal/control-center/enterprise-ops/unified'),
  g('admin/internal/control-center/enterprise-ops/trust-safety/cases'),
  g('admin/internal/control-center/enterprise-ops/marketing/overview'),
  g('admin/internal/control-center/enterprise-ops/compliance/overview'),
  g('admin/internal/control-center/enterprise-ops/platform-health'),
  g('admin/internal/control-center/enterprise-ops/incidents'),
  g('admin/internal/control-center/enterprise-ops/access/custom-roles'),
  g('admin/internal/control-center/enterprise-ops/config'),
  g('admin/internal/control-center/enterprise-ops/marketplace/overview'),
  g('admin/internal/control-center/enterprise-ops/business/overview'),
];
const CC_ENTERPRISE_OPS_WRITE: readonly AllowRoute[] = [
  p('admin/internal/control-center/enterprise-ops/governed-actions'),
  p('admin/internal/control-center/enterprise-ops/governed-actions/:id/approve'),
  p('admin/internal/control-center/enterprise-ops/governed-actions/:id/reject'),
  p('admin/internal/control-center/enterprise-ops/governed-actions/:id/withdraw'),
  p('admin/internal/control-center/enterprise-ops/governed-actions/:id/retry'),
  p('admin/internal/control-center/enterprise-ops/support/tickets/:id/route'),
  p('admin/internal/control-center/enterprise-ops/support/tickets/:id/escalate'),
  p('admin/internal/control-center/enterprise-ops/support/tickets/:id/first-response'),
  p('admin/internal/control-center/enterprise-ops/trust-safety/cases'),
  p('admin/internal/control-center/enterprise-ops/compliance/items'),
  p('admin/internal/control-center/enterprise-ops/compliance/sync-signals'),
  p('admin/internal/control-center/enterprise-ops/incidents'),
  p('admin/internal/control-center/enterprise-ops/incidents/:id/notes'),
  p('admin/internal/control-center/enterprise-ops/access/custom-roles'),
  p('admin/internal/control-center/enterprise-ops/access/custom-roles/:id/submit'),
  p('admin/internal/control-center/enterprise-ops/access/delegations'),
];

/** Every internal role may read who it is and open the dashboards the service grants it. */
const BASE: readonly AllowRoute[] = [
  g('auth/me'), g('admin/internal/me'), g('admin/internal/dashboards/:key'),
  // Help Center (Workstream F): every seat may ask; what it SEES is decided per request from its effective seats (help-authz.ts). Reading help grants no operational authority.
  g('admin/internal/help/catalogue'), g('admin/internal/help/search'), g('admin/internal/help/context'), g('admin/internal/help/export'),
  g('admin/internal/help/articles/:id'), g('admin/internal/help/articles/:id/media/:file'), p('admin/internal/help/feedback'),
  g('admin/internal/help/governance'), p('admin/internal/help/governance/articles/:id/archive'), p('admin/internal/help/governance/articles/:id/restore'),
  g('admin/internal/control-center/executive'), g('admin/internal/control-center/executive/export.csv'), g('admin/internal/control-center/markets'),
  // Shared shell search: categories are role-gated inside the service (never returns PHI).
  g('admin/internal/control-center/admin-search'),
  // ENT-03/04 reporting reads (domain ABAC + export capability re-checked in the service; flag OFF by default).
  ...CC_REPORTING_READ,
  // R11-21 Unified Business Calendar reads (assignment ABAC in the service; flag OFF by default).
  g('admin/internal/control-center/calendar'),
  g('admin/internal/control-center/calendar/catalogue'),
  ...CC_ENTERPRISE_OPS_READ,
];
/** FIN-01 Business SaaS billing read contracts (registry + projections; per-org rows unavailable until product APIs). */
const CC_BILLING_READ: readonly AllowRoute[] = [g('admin/internal/control-center/billing-subscriptions')];

/** SEO settings (src/seo-settings, agreed with the SEO work on 3 Dec 2026): per-surface access is checked in that service (kiorly-marketplace: marketing; kiorly-site: kiorly_marketing; robots and redirects maker-checker). */
const SEO_SETTINGS: readonly AllowRoute[] = [
  g('admin/seo-settings/:surface'), g('admin/seo-settings/:surface/:section/versions'), p('admin/seo-settings/:surface/:section'),
  p('admin/seo-settings/:surface/versions/:id/approve'), p('admin/seo-settings/:surface/versions/:id/reject'), p('admin/seo-settings/:surface/versions/:id/withdraw'),
  p('admin/seo-settings/:surface/:section/rollback'), p('admin/seo-settings/:surface/:section/validate'),
];
const SEO_QUALITY: readonly AllowRoute[] = [g('admin/growth/seo-automation/overview'), g('admin/growth/seo-automation/reports'), g('admin/growth/seo-automation/indexation'), g('admin/growth/seo-automation/vitals')];
const CAMPAIGNS_READ: readonly AllowRoute[] = [g('admin/growth/campaigns'), g('admin/growth/campaigns/:id'), g('admin/growth/campaigns/:id/report')];
/** Patient feedback engine (contracts 1.64.0): marketing edits the rating questions and tags per provider type (AR/EN); moderation stays with operations. */
const REVIEW_QUESTIONS: readonly AllowRoute[] = [g('admin/feedback/config/:type'), { m: 'PUT', path: 'admin/feedback/config/:type' }];
const LEADS_READ: readonly AllowRoute[] = [g('admin/leads'), g('admin/leads/summary'), g('admin/leads/:id'), g('admin/partner-leads'), g('admin/partner-leads/funnel')];
const SEAL_VERIFY: readonly AllowRoute[] = [g('admin/audit-integrity/verify'), g('admin/comms/audit/verify')];
const STAFF: readonly AllowRoute[] = [g('admin/internal/staff'), p('admin/internal/staff'), p('admin/internal/staff/:id/offboard'), p('admin/internal/staff/:id/reassign'), g('admin/internal/access-reviews'), p('admin/internal/access-reviews')];
const CC_SUPPORT: readonly AllowRoute[] = [
  g('admin/internal/control-center/support-tickets'), p('admin/internal/control-center/support-tickets'),
  g('admin/internal/control-center/support-tickets/:id'), patch('admin/internal/control-center/support-tickets/:id'), g('admin/internal/control-center/markets'),
];
/** Unified Audit Center (scoped AuditLog search; redacted). */
const CC_AUDIT: readonly AllowRoute[] = [g('admin/internal/control-center/audit-events')];
/** Customer Success Center: support works tasks / escalations, sales reads the portfolio (organisation references only; capabilities re-checked in the service). */
const CS_WORK: readonly AllowRoute[] = [
  g('admin/internal/control-center/customer-success/overview'), g('admin/internal/control-center/customer-success/orgs/:orgRef'),
  g('admin/internal/control-center/customer-success/adoption'), g('admin/internal/control-center/customer-success/tasks'),
  p('admin/internal/control-center/customer-success/tasks'), patch('admin/internal/control-center/customer-success/tasks/:id'),
];
/** OPS-03 Renewal & Retention (under CS; flag CONTROL_CENTER_RENEWAL_RETENTION_ENABLED). */
const CS_RENEWALS: readonly AllowRoute[] = [
  g('admin/internal/control-center/customer-success/renewals/overview'),
  g('admin/internal/control-center/customer-success/renewals/orgs/:orgRef'),
  g('admin/internal/control-center/customer-success/renewals/orgs/:orgRef/notes'),
  p('admin/internal/control-center/customer-success/renewals/orgs/:orgRef/notes'),
  patch('admin/internal/control-center/customer-success/renewals/notes/:id'),
  p('admin/internal/control-center/customer-success/renewals/orgs/:orgRef/follow-ups'),
  g('admin/internal/control-center/customer-success/renewals/reports/:kind'),
  g('admin/internal/control-center/customer-success/renewals/reports/:kind/export.csv'),
];
const CS_READ: readonly AllowRoute[] = [...CS_WORK.filter((r) => r.m === 'GET'), ...CS_RENEWALS.filter((r) => r.m === 'GET')];
/** PROV Provider 360 registry + profile (operational metadata only). */
const PROV_READ: readonly AllowRoute[] = [
  g('admin/internal/control-center/providers'),
  g('admin/internal/control-center/providers/saved-views'),
  g('admin/internal/control-center/providers/saved-views/:id/results'),
  g('admin/internal/control-center/providers/analytics'),
  g('admin/internal/control-center/providers/:orgRef/migration'),
  g('admin/internal/control-center/providers/:orgRef'),
];
const PROV_WORK: readonly AllowRoute[] = [
  ...PROV_READ,
  p('admin/internal/control-center/providers/:orgRef/migration/jobs'),
  p('admin/internal/control-center/providers/saved-views'),
  { m: 'DELETE', path: 'admin/internal/control-center/providers/saved-views/:id' },
];
/** R10-19 / R11-02 Activity policies (Business; resource ABAC in service). */
const CC_ACTIVITY_READ: readonly AllowRoute[] = [
  g('admin/internal/control-center/activity-policies/defaults'),
  g('admin/internal/control-center/activity-policies'),
];
const CC_ACTIVITY_WRITE: readonly AllowRoute[] = [
  ...CC_ACTIVITY_READ,
  p('admin/internal/control-center/activity-policies'),
  p('admin/internal/control-center/activity-policies/:id/activate'),
  p('admin/internal/control-center/activity-policies/classify'),
];
/** R10-20 / R11-05 automated provider follow-ups (Business; execution ignores client facts). */
const FOLLOWUP_READ: readonly AllowRoute[] = [
  g('admin/internal/control-center/provider-followups/rules'),
  g('admin/internal/control-center/provider-followups/runs'),
];
const FOLLOWUP_WRITE: readonly AllowRoute[] = [
  ...FOLLOWUP_READ,
  p('admin/internal/control-center/provider-followups/rules/seed'),
  p('admin/internal/control-center/provider-followups/rules'),
  p('admin/internal/control-center/provider-followups/rules/:id/enable'),
  p('admin/internal/control-center/provider-followups/rules/:id/disable'),
  p('admin/internal/control-center/provider-followups/rules/:id/pause'),
  p('admin/internal/control-center/provider-followups/rules/:id/resume'),
  p('admin/internal/control-center/provider-followups/simulate'),
  p('admin/internal/control-center/provider-followups/evaluate'),
  p('admin/internal/control-center/provider-followups/runs/:id/cancel'),
];
const FOLLOWUP_APPROVE: readonly AllowRoute[] = [
  ...FOLLOWUP_WRITE,
  p('admin/internal/control-center/provider-followups/runs/:id/approve'),
];
/** R10-17 / R11-02 Provider acquisition CRM (Growth SoR; no PHI). */
const CC_PAC_READ: readonly AllowRoute[] = [
  g('admin/internal/control-center/provider-acquisition/prospects'),
  g('admin/internal/control-center/provider-acquisition/prospects/:id'),
  g('admin/internal/control-center/provider-acquisition/prospects/:id/duplicates'),
];
const CC_PAC_WRITE: readonly AllowRoute[] = [
  ...CC_PAC_READ,
  p('admin/internal/control-center/provider-acquisition/prospects'),
  p('admin/internal/control-center/provider-acquisition/prospects/import'),
  { m: 'PATCH', path: 'admin/internal/control-center/provider-acquisition/prospects/:id' },
];
/** kiorly_ops stays below admin level on the routes ADR-062 marks `admin` (kiorly-roles.ts): activate and prospect import are admin-only. */
const KIORLY_ADMIN_ONLY_PATHS: readonly string[] = [
  'admin/internal/control-center/activity-policies/:id/activate',
  'admin/internal/control-center/provider-acquisition/prospects/import',
];
const belowAdmin = (routes: readonly AllowRoute[]): readonly AllowRoute[] => routes.filter((r) => !KIORLY_ADMIN_ONLY_PATHS.includes(r.path));
/** ENT-02 CMS publishing (content hub) + R10-08/09 builder/DAM. Approve/publish/rollback/restore/safe-delete stay on supers + legal; scoped marketing gets draft/blocks/DAM write. Surface ABAC (CMS-10) in service. */
const CMS_READ: readonly AllowRoute[] = [
  g('admin/internal/control-center/cms/catalogue'), g('admin/internal/control-center/cms/ops-summary'),
  g('admin/internal/control-center/cms/documents'), g('admin/internal/control-center/cms/documents/:id'),
  g('admin/internal/control-center/cms/documents/:id/history'), g('admin/internal/control-center/cms/documents/:id/compare'), g('admin/internal/control-center/cms/staging'),
  g('admin/internal/control-center/cms/dam/catalogue'), g('admin/internal/control-center/cms/dam/assets'),
  g('admin/internal/control-center/cms/dam/assets/:id'), g('admin/internal/control-center/cms/dam/assets/:id/content'),
];
const CMS_WRITE: readonly AllowRoute[] = [
  ...CMS_READ,
  p('admin/internal/control-center/cms/documents'), patch('admin/internal/control-center/cms/documents/:id'),
  p('admin/internal/control-center/cms/documents/:id/validate'), p('admin/internal/control-center/cms/documents/:id/preview'),
  p('admin/internal/control-center/cms/documents/:id/submit'), p('admin/internal/control-center/cms/documents/:id/schedule'),
  p('admin/internal/control-center/cms/documents/:id/withdraw'),
  p('admin/internal/control-center/cms/documents/:id/blocks'),
  p('admin/internal/control-center/cms/media/validate'), p('admin/internal/control-center/cms/blocks/validate'),
  p('admin/internal/control-center/cms/dam/assets'), p('admin/internal/control-center/cms/dam/assets/:id/versions'),
  patch('admin/internal/control-center/cms/dam/assets/:id'),
  p('admin/internal/control-center/cms/dam/assets/:id/archive'), p('admin/internal/control-center/cms/dam/assets/:id/restore'),
];
const CMS_APPROVE: readonly AllowRoute[] = [
  ...CMS_WRITE,
  p('admin/internal/control-center/cms/documents/:id/approve'), p('admin/internal/control-center/cms/documents/:id/reject'),
  p('admin/internal/control-center/cms/documents/:id/publish'), p('admin/internal/control-center/cms/documents/:id/verify'),
  p('admin/internal/control-center/cms/documents/:id/rollback'), p('admin/internal/control-center/cms/documents/:id/restore'),
  { m: 'DELETE', path: 'admin/internal/control-center/cms/dam/assets/:id' },
];
/** Marketplace-only patient account admin — not on kiorly_support / Business LOOKUP (needs_product_api for Business). */
const LOOKUP: readonly AllowRoute[] = [g('admin/internal/support/lookup'), ...CC_SUPPORT, ...CC_AUDIT, ...CC_ENTERPRISE_OPS_WRITE];
const LEGAL_ACTIONS: readonly AllowRoute[] = [p('admin/internal/legal/seal-verify'), ...CC_AUDIT];
/** Plan prices: read + propose/preview/withdraw (approve stays super_admin / pricing_publisher). */
const PLANS_PROPOSE: readonly AllowRoute[] = [
  g('admin/kiorly-plans'), p('admin/kiorly-plans/prices/preview'), g('admin/kiorly-plans/proposals'),
  p('admin/kiorly-plans/proposals'), p('admin/kiorly-plans/proposals/:id/withdraw'), p('admin/kiorly-plans/clinic/:planId/prices'),
];
/** Delegated publish of a pending price proposal (still two-person vs the proposer). */
const PLANS_PUBLISH: readonly AllowRoute[] = [
  p('admin/kiorly-plans/proposals/:id/approve'), p('admin/kiorly-plans/proposals/:id/reject'),
];
/** Workstream C Commercial Management Center (Business; COM-01..15). */
const CC_COM_READ: readonly AllowRoute[] = [
  g('admin/internal/control-center/commercial-management/catalogue'),
  g('admin/internal/control-center/commercial-management/overview'),
  g('admin/internal/control-center/commercial-management/dental'),
  g('admin/internal/control-center/commercial-management/change-history'),
  g('admin/internal/control-center/commercial-management/lifecycle'),
  g('admin/internal/control-center/commercial-management/packages'),
  g('admin/internal/control-center/commercial-management/entitlements'),
  g('admin/internal/control-center/commercial-management/offers'),
  g('admin/internal/control-center/commercial-management/checkout-authority'),
  p('admin/internal/control-center/commercial-management/prices/simulate'),
  p('admin/internal/control-center/commercial-management/offers/preview'),
  p('admin/internal/control-center/commercial-management/offers/:id/expire'),
  p('admin/internal/control-center/commercial-management/eligibility'),
  p('admin/internal/control-center/commercial-management/checkout-quote'),
];
const CC_COM_WRITE: readonly AllowRoute[] = [
  p('admin/internal/control-center/commercial-management/proposals'),
  p('admin/internal/control-center/commercial-management/packages/actions'),
  p('admin/internal/control-center/commercial-management/prices/validate'),
  p('admin/internal/control-center/commercial-management/proposals/:id/withdraw'),
  p('admin/internal/control-center/commercial-management/offers/validate'),
  p('admin/internal/control-center/commercial-management/offers'),
  { m: 'PATCH', path: 'admin/internal/control-center/commercial-management/offers/:id' },
  p('admin/internal/control-center/commercial-management/offers/:id/submit'),
  p('admin/internal/control-center/commercial-management/offers/:id/withdraw'),
  p('admin/internal/control-center/commercial-management/subscription-transition'),
];
const CC_COM_APPROVE: readonly AllowRoute[] = [
  p('admin/internal/control-center/commercial-management/proposals/:id/approve'),
  p('admin/internal/control-center/commercial-management/proposals/:id/reject'),
  p('admin/internal/control-center/commercial-management/offers/:id/approve'),
  p('admin/internal/control-center/commercial-management/offers/:id/reject'),
  p('admin/internal/control-center/commercial-management/offers/:id/pause'),
];
/** Marketplace commission drafts (money ledger stays finance/super_admin). */
const MX_COMMISSION_DRAFT: readonly AllowRoute[] = [
  g('admin/commissions/marketplace'), p('admin/commissions/marketplace/drafts'), p('admin/commissions/marketplace/:id/submit'),
  p('admin/commissions/marketplace/:id/withdraw'), p('admin/commissions/marketplace/preview'), g('admin/commissions/capabilities'),
];

/** Identity Governance Center. The service limits each steward to its own domain; every approval also needs a fresh step-up on the route. */
const IDENTITY_STEWARD: readonly AllowRoute[] = [
  p('identity/practitioners'), p('identity/facilities'), p('identity/organizations'), p('identity/branches'), p('identity/workforce'), p('identity/facilities/:id/operator'),
  g('identity/records/:type/:id'), p('identity/records/:type/:id/status'), p('identity/resolve'), g('identity/organizations/:id/overview'),
  p('identity/organizations/:id/units'), p('identity/units/:id/deactivate'), p('identity/disputes'), p('identity/disputes/:id/resolve'),
  p('identity/registrations'), p('identity/registrations/:id/revoke'), p('identity/mappings'), p('identity/mappings/:id/status'),
  g('identity/governance/queues'), p('identity/governance/duplicates/scan'), g('identity/governance/duplicates'), p('identity/governance/duplicates/:id/dismiss'),
  p('identity/governance/proposals/merge'), p('identity/governance/proposals/unmerge'), p('identity/governance/proposals/correction'),
  g('identity/governance/proposals/:id'), p('identity/governance/proposals/:id/approve'), p('identity/governance/proposals/:id/reject'),
  p('identity/migration/dry-runs'), g('identity/migration/runs'), g('identity/migration/runs/:id/summary'), g('identity/migration/runs/:id'),
  p('identity/migration/runs/:id/proposals'), p('identity/migration/proposals/:id/approve'),
];

/** IDP-05 / FINAL-GAP-09 Identity Provider + Migration Management — only identity_provider_steward (not org/workforce stewards). Product supers do not inherit. */
const IDP_PROVIDER_OPS: readonly AllowRoute[] = [
  g('admin/internal/control-center/identity-providers'), g('admin/internal/control-center/identity-providers/summary'),
  g('admin/internal/control-center/identity-providers/provider-management'),
  g('admin/internal/control-center/identity-providers/capabilities'), g('admin/internal/control-center/identity-providers/lifecycle'),
  g('admin/internal/control-center/identity-providers/configs'), g('admin/internal/control-center/identity-providers/health'),
  g('admin/internal/control-center/identity-providers/modes'), g('admin/internal/control-center/identity-providers/approvals'),
  g('admin/internal/control-center/identity-providers/audit'),
  g('admin/internal/control-center/identity-providers/migration/readiness'),
  g('admin/internal/control-center/identity-providers/migration/jobs'),
  g('admin/internal/control-center/identity-providers/migration/jobs/:id'),
  g('admin/internal/control-center/identity-providers/migration/jobs/:id/history'),
  g('admin/internal/control-center/identity-providers/migration/jobs/:id/evidence'),
  p('admin/internal/control-center/identity-providers/lifecycle/transition'),
  p('admin/internal/control-center/identity-providers/migration/cohorts/synthetic'),
  p('admin/internal/control-center/identity-providers/migration/jobs'),
  p('admin/internal/control-center/identity-providers/migration/jobs/:id/preview'),
  p('admin/internal/control-center/identity-providers/migration/jobs/:id/execute'),
  p('admin/internal/control-center/identity-providers/migration/jobs/:id/resume'),
  p('admin/internal/control-center/identity-providers/migration/jobs/:id/retry'),
  p('admin/internal/control-center/identity-providers/migration/jobs/:id/reconcile'),
  p('admin/internal/control-center/identity-providers/migration/jobs/:id/rollback'),
];

/**
 * Identity stewards are not Executive Intelligence readers: the executive handlers' own @Roles (executive-dashboard.controller.ts EXEC_ROLES) leave them out, but an
 * allow-list entry REPLACES @Roles for a scoped role, so listing the executive routes in BASE silently granted them (and, being global-scope seats, every workspace slice
 * of the KPI overview and its CSV export). Recovery D regression RD-D-04: the stewards get BASE without those two routes.
 */
const EXEC_ROUTE_PATHS: readonly string[] = ['admin/internal/control-center/executive', 'admin/internal/control-center/executive/export.csv'];
const BASE_NO_EXEC: readonly AllowRoute[] = BASE.filter((r) => !EXEC_ROUTE_PATHS.includes(r.path));

const ALL_DASHBOARDS = DASHBOARDS;

export const INTERNAL_ROLES: readonly InternalRole[] = [
  // ── Control Center break-glass + product supers (13 Dec 2026) ──
  { role: 'platform_owner', brand: 'marketplace', productScope: 'global', department: 'super', scoped: false, dashboards: ALL_DASHBOARDS, stepUp: true, allow: [] },
  /** @deprecated Compatibility alias of platform_owner — migrate accounts; do not grant for new day-to-day work. */
  { role: 'super_admin', brand: 'marketplace', productScope: 'global', department: 'super', scoped: false, dashboards: ALL_DASHBOARDS, allow: [], deprecated: true },
  { role: 'marketplace_super_admin', brand: 'marketplace', productScope: 'marketplace', department: 'super', scoped: false, dashboards: ALL_DASHBOARDS, allow: [] },
  { role: 'business_super_admin', brand: 'kiorly', productScope: 'business', department: 'super', scoped: false, dashboards: ALL_DASHBOARDS, allow: [] },
  // ── Marketplace department roles ──
  { role: 'ops_admin', brand: 'marketplace', productScope: 'marketplace', department: 'operations', scoped: false, dashboards: ['operations'], allow: [] },
  // PASSPORT V2 g7 s23: narrow queue seats for the Passport operations console. Unscoped like ops_admin; the console itself enforces queue, market, organization and branch. They hold NO clinical access.
  { role: 'passport_ops_identity', brand: 'marketplace', productScope: 'marketplace', department: 'operations', scoped: false, dashboards: ['operations'], allow: [] },
  { role: 'passport_ops_privacy', brand: 'marketplace', productScope: 'marketplace', department: 'operations', scoped: false, dashboards: ['operations'], allow: [] },
  { role: 'passport_ops_integration', brand: 'marketplace', productScope: 'marketplace', department: 'operations', scoped: false, dashboards: ['operations'], allow: [] },
  { role: 'finance', brand: 'marketplace', productScope: 'global', department: 'finance', scoped: false, dashboards: ['finance'], stepUp: true, allow: [] },
  { role: 'support', brand: 'marketplace', productScope: 'marketplace', department: 'support', scoped: false, dashboards: ['support'], allow: [] },
  { role: 'growth_admin', brand: 'marketplace', productScope: 'marketplace', department: 'growth', scoped: false, dashboards: ['marketing'], allow: [] },
  { role: 'marketing', brand: 'marketplace', productScope: 'marketplace', department: 'marketing', scoped: true, dashboards: ['marketing'], allow: [...BASE, ...SEO_SETTINGS, ...SEO_QUALITY, ...CAMPAIGNS_READ, ...REVIEW_QUESTIONS, ...PLANS_PROPOSE, ...MX_COMMISSION_DRAFT, ...CMS_WRITE, ...CC_REPORTING_WRITE, ...CC_COM_READ, ...CC_COM_WRITE] },
  /** Delegated publisher for plan prices (maker-checker): may approve/reject proposals; never edits site content alone. */
  { role: 'pricing_publisher', brand: 'marketplace', productScope: 'business', department: 'marketing', scoped: true, dashboards: ['marketing'], allow: [...BASE, ...PLANS_PROPOSE, ...PLANS_PUBLISH, ...CC_BILLING_READ, ...CC_COM_READ, ...CC_COM_WRITE, ...CC_COM_APPROVE] },
  { role: 'sales', brand: 'marketplace', productScope: 'marketplace', department: 'sales', scoped: true, dashboards: ['sales'], allow: [...BASE, ...LEADS_READ, g('admin/growth/corporate/accounts'), g('admin/commissions/summary')] },
  { role: 'legal', brand: 'marketplace', productScope: 'global', department: 'legal', scoped: true, dashboards: ['legal'], stepUp: true, allow: [...BASE, ...SEAL_VERIFY, ...LEGAL_ACTIONS, ...CMS_APPROVE, ...CC_REPORTING_WRITE, ...CC_ENTERPRISE_OPS_WRITE] },
  { role: 'hr', brand: 'marketplace', productScope: 'global', department: 'hr', scoped: true, dashboards: ['hr', 'access-review'], stepUp: true, allow: [...BASE, ...STAFF, ...CC_ENTERPRISE_OPS_WRITE] },
  { role: 'identity_provider_steward', brand: 'marketplace', productScope: 'global', department: 'operations', scoped: true, dashboards: [], allow: [...BASE_NO_EXEC, ...IDENTITY_STEWARD, ...IDP_PROVIDER_OPS, ...CC_ENTERPRISE_OPS_WRITE] },
  { role: 'identity_org_steward', brand: 'marketplace', productScope: 'global', department: 'operations', scoped: true, dashboards: [], allow: [...BASE_NO_EXEC, ...IDENTITY_STEWARD, ...CC_ENTERPRISE_OPS_WRITE] },
  { role: 'identity_workforce_steward', brand: 'marketplace', productScope: 'global', department: 'operations', scoped: true, dashboards: [], allow: [...BASE_NO_EXEC, ...IDENTITY_STEWARD, ...CC_ENTERPRISE_OPS_WRITE] },
  // ── Kiorly for Business (kiorly_ops and kiorly_admin are the ADR-062 roles; their routes stay in kiorly-roles.ts) ──
  { role: 'kiorly_admin', brand: 'kiorly', productScope: 'business', department: 'operations', scoped: true, dashboards: ['operations'], allow: [...BASE, ...CC_BILLING_READ, ...CC_REPORTING_WRITE, ...CC_ENTERPRISE_OPS_WRITE, ...CC_COM_READ, ...CC_COM_WRITE, ...FOLLOWUP_APPROVE, ...CC_ACTIVITY_WRITE, ...CC_PAC_WRITE] },
  { role: 'kiorly_ops', brand: 'kiorly', productScope: 'business', department: 'operations', scoped: true, dashboards: ['operations'], allow: [...BASE, ...CC_BILLING_READ, ...CC_COM_READ, ...FOLLOWUP_WRITE, ...belowAdmin(CC_ACTIVITY_WRITE), ...belowAdmin(CC_PAC_WRITE)] },
  { role: 'kiorly_marketing', brand: 'kiorly', productScope: 'business', department: 'marketing', scoped: true, dashboards: ['marketing'], allow: [...BASE, ...SEO_SETTINGS, ...PLANS_PROPOSE, ...CMS_WRITE, ...CC_COM_READ, ...CC_COM_WRITE] },
  { role: 'kiorly_sales', brand: 'kiorly', productScope: 'business', department: 'sales', scoped: true, dashboards: ['sales'], allow: [...BASE, ...LEADS_READ, ...CS_READ, ...PROV_READ, ...FOLLOWUP_READ, ...CC_PAC_WRITE, ...CC_ACTIVITY_READ] },
  { role: 'kiorly_finance', brand: 'kiorly', productScope: 'business', department: 'finance', scoped: true, dashboards: ['finance'], stepUp: true, allow: [...BASE, g('admin/fee-statements'), g('admin/commissions/policy'), ...CC_BILLING_READ, ...CC_REPORTING_WRITE, ...CC_COM_READ, ...PROV_READ] },
  { role: 'kiorly_legal', brand: 'kiorly', productScope: 'business', department: 'legal', scoped: true, dashboards: ['legal'], stepUp: true, allow: [...BASE, ...LEGAL_ACTIONS, ...CMS_APPROVE, ...CC_REPORTING_WRITE, ...PROV_READ] },
  { role: 'kiorly_hr', brand: 'kiorly', productScope: 'business', department: 'hr', scoped: true, dashboards: ['hr', 'access-review'], stepUp: true, allow: [...BASE, ...STAFF] },
  { role: 'kiorly_support', brand: 'kiorly', productScope: 'business', department: 'support', scoped: true, dashboards: ['support'], allow: [...BASE, ...LOOKUP, ...CS_WORK, ...CS_RENEWALS.filter((r) => r.m === 'GET' || r.path.includes('/follow-ups')), ...PROV_WORK, ...FOLLOWUP_READ] },
];
// Marketplace support reaches the masked lookup through @Roles on the route (support is not scoped).

export const INTERNAL_ROLE_NAMES: readonly string[] = INTERNAL_ROLES.map((r) => r.role);
const BY_ROLE = new Map(INTERNAL_ROLES.map((r) => [r.role, r]));
export const internalRole = (role: string): InternalRole | undefined => BY_ROLE.get(role);
/** Marketplace-brand department roles that are deny-by-default (Business family handled with the Kiorly allow-list). */
export const KIORLY_SCOPED_ROLES: readonly string[] = INTERNAL_ROLES.filter((r) => r.brand === 'marketplace' && r.scoped).map((r) => r.role);
export const KIORLY_DEPARTMENT_ROLES: readonly string[] = INTERNAL_ROLES.filter((r) => r.brand === 'kiorly' && r.role !== 'kiorly_ops' && r.role !== 'kiorly_admin' && r.role !== 'business_super_admin').map((r) => r.role);
/** Roles that keep plain `@Roles` behaviour (a token holding one of them is decided by `@Roles` OR by the allow-list of its scoped roles). */
export const BROAD_ROLES: readonly string[] = INTERNAL_ROLES.filter((r) => !r.scoped).map((r) => r.role);

export const PLATFORM_OWNER_ROLES: readonly string[] = ['platform_owner', 'super_admin'];
export const MARKETPLACE_SUPER_ROLES: readonly string[] = ['marketplace_super_admin'];
export const BUSINESS_SUPER_ROLES: readonly string[] = ['business_super_admin'];

const norm = (s: string): string => s.split('/').filter(Boolean).join('/');
export const allowKey = (m: string, path: string): string => `${m} ${norm(path)}`;
const ALLOW_BY_ROLE = new Map(INTERNAL_ROLES.map((r) => [r.role, new Set(r.allow.map((a) => allowKey(a.m, a.path)))]));

/** True when one of the scoped roles of the token lists this route. */
export const scopedAllows = (roles: readonly string[], routeKey: string | undefined): boolean =>
  !!routeKey && roles.some((r) => internalRole(r)?.scoped === true && ALLOW_BY_ROLE.get(r)!.has(routeKey));
export const hasKiorlyScopedRole = (roles: readonly string[]): boolean => roles.some((r) => KIORLY_SCOPED_ROLES.includes(r));
export const hasBroadRole = (roles: readonly string[]): boolean => roles.some((r) => BROAD_ROLES.includes(r));

export const productScopeOf = (role: string): ProductScope | undefined => internalRole(role)?.productScope;
export const scopesOf = (roles: readonly string[]): ProductScope[] => {
  const s = new Set<ProductScope>();
  for (const r of roles) {
    const sc = productScopeOf(r);
    if (sc) s.add(sc);
  }
  return [...s];
};
export const isPlatformOwner = (roles: readonly string[]): boolean => roles.some((r) => PLATFORM_OWNER_ROLES.includes(r));
/**
 * Temporary cross-workspace bypass for legacy OpsOnly seats (migration gate).
 * Owner: platform Control Center. Retire when Passport seat migration maps these to scoped roles.
 * Kill with CONTROL_CENTER_LEGACY_BROAD_WORKSPACE=false (then only productScope applies).
 */
export const LEGACY_BROAD_WORKSPACE_ROLES = ['ops_admin', 'finance', 'support', 'growth_admin'] as const;
export const LEGACY_BROAD_WORKSPACE_EXCEPTION = {
  id: 'NX-CC-LEGACY-BROAD-WORKSPACE',
  roles: LEGACY_BROAD_WORKSPACE_ROLES,
  owner: 'platform-control-center',
  reason: 'OpsOnly catalogue historically spanned Global+Marketplace+Business; keep until seat migration',
  retireWhen: 'Passport CC holders migrated off broad roles; migration dry-run applied',
  envKill: 'CONTROL_CENTER_LEGACY_BROAD_WORKSPACE=false',
} as const;

export function legacyBroadWorkspaceEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const v = (env.CONTROL_CENTER_LEGACY_BROAD_WORKSPACE ?? 'true').trim().toLowerCase();
  return !(v === 'false' || v === '0' || v === 'off' || v === 'no');
}

/**
 * Workspace access:
 * - platform_owner / legacy super_admin → all workspaces (break-glass).
 * - marketplace_super_admin / business_super_admin alone → hard product isolation.
 * - Legacy broad department roles → all workspaces only while LEGACY_BROAD_WORKSPACE_EXCEPTION is enabled.
 */
export function canAccessWorkspace(
  roles: readonly string[],
  workspace: ProductScope,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (isPlatformOwner(roles)) return true;
  const legacyBroad = roles.some((r) => (LEGACY_BROAD_WORKSPACE_ROLES as readonly string[]).includes(r));
  if (legacyBroad && legacyBroadWorkspaceEnabled(env)) return true;
  return scopesOf(roles).includes(workspace);
}

/** Business-family roles (ADR-062 + business_super_admin). */
export const isBusinessFamilyRole = (r: string): boolean =>
  r === 'business_super_admin' || r.startsWith('kiorly_') || r === 'kiorly_ops' || r === 'kiorly_admin';
export const hasBusinessFamilyRole = (roles: readonly string[]): boolean => roles.some(isBusinessFamilyRole);
/** Marketplace-family roles (marketplace supers + kiorly-brand non-global department roles that are not break-glass). */
export const isMarketplaceFamilyRole = (r: string): boolean => {
  if (PLATFORM_OWNER_ROLES.includes(r) || isBusinessFamilyRole(r)) return false;
  const ir = internalRole(r);
  return !!ir && (ir.productScope === 'marketplace' || r === 'marketplace_super_admin');
};
export const hasMarketplaceFamilyRole = (roles: readonly string[]): boolean => roles.some(isMarketplaceFamilyRole);
/** Mixed marketplace + Business families without break-glass → refuse (extends ADR-062). */
export const hasForbiddenScopeMix = (roles: readonly string[]): boolean =>
  hasBusinessFamilyRole(roles) && hasMarketplaceFamilyRole(roles) && !isPlatformOwner(roles);

/** Whether `@Roles` need list is satisfied, including Control Center supers as stand-ins for legacy super_admin where workspace allows. */
export function rolesSatisfyNeed(roles: readonly string[], need: readonly string[] | undefined, workspace?: ProductScope): boolean {
  if (!need?.length) return true;
  if (need.some((n) => roles.includes(n))) return true;
  // Legacy super_admin requirement: platform_owner always; product supers only in their own workspace
  // (not on Global-tagged governance routes such as flags / Pay control plane).
  if (need.includes('super_admin')) {
    if (isPlatformOwner(roles)) return true;
    // Product supers only when workspace is known and matches — undefined workspace must not expand privilege.
    if (roles.includes('marketplace_super_admin') && workspace === 'marketplace') return true;
    if (roles.includes('business_super_admin') && workspace === 'business') return true;
  }
  if (need.includes('ops_admin')) {
    if (roles.includes('marketplace_super_admin') || roles.includes('business_super_admin') || isPlatformOwner(roles)) return true;
  }
  return false;
}

/** Dashboards a token may open, per brand. platform_owner / legacy super_admin: all, both brands. Product supers: own brand only. */
export function dashboardsOf(roles: readonly string[]): Array<{ key: DashboardKey; brand: Brand; role: string }> {
  const out: Array<{ key: DashboardKey; brand: Brand; role: string }> = []; const seen = new Set<string>();
  for (const r of roles) {
    const ir = internalRole(r); if (!ir) continue;
    const brands: Brand[] =
      PLATFORM_OWNER_ROLES.includes(r) ? ['marketplace', 'kiorly'] :
      r === 'marketplace_super_admin' ? ['marketplace'] :
      r === 'business_super_admin' ? ['kiorly'] :
      [ir.brand];
    for (const b of brands) for (const k of ir.dashboards) { const id = `${b}:${k}`; if (!seen.has(id)) { seen.add(id); out.push({ key: k, brand: b, role: r }); } }
  }
  return out;
}
export const canOpenDashboard = (roles: readonly string[], key: string, brand: string): boolean => dashboardsOf(roles).some((d) => d.key === key && d.brand === brand);
/** Departments whose actions need a fresh MFA step-up (acr=urn:kiorly:acr:mfa, auth_time within 5 minutes). */
export const STEP_UP_ROLES: readonly string[] = INTERNAL_ROLES.filter((r) => r.stepUp).map((r) => r.role);

/**
 * Flag console ownership (adapted from business-super-admin PR; three-workspace Control Center).
 * Provider product flags → Business console; marketplace / Passport / `all` → Marketplace console.
 * `platform_owner` / legacy `super_admin` may change either console (`all`).
 */
export type FlagConsole = 'marketplace' | 'business' | 'all';
export const BUSINESS_FLAG_PRODUCTS: readonly string[] = [
  'kiorly-clinic', 'kiorly-nurse', 'kiorly-pharmacy', 'kiorly-lab', 'kiorly-dental', 'kiorly-radiology',
];
export const flagOwner = (product: string): Exclude<FlagConsole, 'all'> =>
  BUSINESS_FLAG_PRODUCTS.includes(product) ? 'business' : 'marketplace';
/** Which flag console a token administers. `null` = no flag admin (department roles). */
export function flagConsoleOf(roles: readonly string[]): FlagConsole | null {
  if (isPlatformOwner(roles)) return 'all';
  if (roles.includes('marketplace_super_admin')) return 'marketplace';
  if (roles.includes('business_super_admin')) return 'business';
  // ops_admin historically listed every flag; reads stay marketplace-scoped (writes remain SuperAdminOnly).
  if (roles.includes('ops_admin')) return 'marketplace';
  return null;
}
export function ownsFlagProduct(roles: readonly string[], product: string): boolean {
  const mine = flagConsoleOf(roles);
  if (!mine) return false;
  if (mine === 'all') return true;
  return mine === flagOwner(product);
}

/** The role matrix as the markdown table of Docs/INTERNAL_ROLES.md (the role-matrix test regenerates it and fails when the doc drifted). */
export function roleMatrixTable(): string {
  const head = '| Role | Brand | Scope | Department | Deny by default | Step-up | Dashboards | Routes beyond @Roles |\n|---|---|---|---|---|---|---|---|';
  const rows = INTERNAL_ROLES.map((r) => `| \`${r.role}\` | ${r.brand} | ${r.productScope} | ${r.department} | ${r.scoped ? 'yes' : 'no'} | ${r.stepUp ? 'yes' : 'no'} | ${r.dashboards.join(', ')} | ${r.allow.length} |`);
  return [head, ...rows].join('\n');
}

/** Flag product → owning console (Docs/INTERNAL_ROLES.md drift table). */
export function flagConsoleTable(products: readonly string[]): string {
  const head = '| Flag product | Owning console | Super who may change it | Workspace |\n|---|---|---|---|';
  const rows = [...products].sort().map((p) => (flagOwner(p) === 'business'
    ? `| \`${p}\` | Kiorly for Business | \`business_super_admin\` / \`platform_owner\` | Business |`
    : `| \`${p}\` | Marketplace | \`marketplace_super_admin\` / \`platform_owner\` | Marketplace |`));
  return [head, ...rows].join('\n');
}
