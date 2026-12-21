import { RequestMethod } from '@nestjs/common';
import { KIORLY_DEPARTMENT_ROLES, scopedAllows } from './internal-roles';

/**
 * Kiorly-only roles (founder decision 28 Nov 2026, option A of `_docs/KIORLY_OPS_ROLE_SPLIT_DECISION.md`, ADR-062).
 *
 *   kiorly_ops    read, review and onboarding actions on Kiorly data (providers, join requests, partner onboarding), read of the Kiorly markets, plans and commission policy
 *   kiorly_admin  everything kiorly_ops may do plus changes within the Kiorly scope (assign and export join requests, partner go-live / pause, enrolment codes, verification decisions)
 *
 * DENY BY DEFAULT. A token carrying either role is refused on every route that is not in KIORLY_ALLOW, whatever `@Roles` says (the allow-list REPLACES the
 * `@Roles` check for these two roles; a route without any `@Roles` is refused for them too). A new route is therefore closed to them until it is listed here, and the
 * generated route-table test (`test/kiorly-roles.int.spec.ts`) proves it for every route of the application.
 *
 * Never allowed to these roles, on purpose: orders, finance, reconciliation, payments, messaging, integrations, flags, operations, outbox, bookings, moderation,
 * growth, anything with patient identifiers, the commission maker-checker flow (propose AND approve: super_admin only), Kiorly market launch and every price approval
 * (super_admin). The same sign-in must never hold both Kiorly and Kiorly roles: such a token is refused everywhere (`FORBIDDEN_MIXED_ROLES`).
 */
export const KIORLY_OPS_ROLE = 'kiorly_ops';
export const KIORLY_ADMIN_ROLE = 'kiorly_admin';
/** ADR-062 roles plus the Kiorly department roles of the internal back office (auth/internal-roles.ts): all of them are the Kiorly family and never mix with Kiorly roles. */
export const KIORLY_ROLES: readonly string[] = [KIORLY_OPS_ROLE, KIORLY_ADMIN_ROLE, ...KIORLY_DEPARTMENT_ROLES];
export const isKiorlyRole = (r: string): boolean => KIORLY_ROLES.includes(r);
export const hasKiorlyRole = (roles: readonly string[]): boolean => roles.some(isKiorlyRole);
/** Business family for ADR-062 mix checks (scoped kiorly_* plus Control Center business_super_admin). */
const isBusinessFamily = (r: string): boolean => isKiorlyRole(r) || r === 'business_super_admin';
/** A token that mixes a Business-family role with any Marketplace/other role is a configuration error and is refused. */
export const hasMixedRoles = (roles: readonly string[]): boolean =>
  roles.some(isBusinessFamily) && roles.some((r) => !isBusinessFamily(r));

export type KiorlyLevel = 'ops' | 'admin';
export interface KiorlyRoute { m: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'; path: string; level: KiorlyLevel; note?: string }

const g = (path: string, level: KiorlyLevel = 'ops', note?: string): KiorlyRoute => ({ m: 'GET', path, level, note });
const p = (path: string, level: KiorlyLevel = 'ops', note?: string): KiorlyRoute => ({ m: 'POST', path, level, note });

/**
 * The explicit allow-list: method + route template WITHOUT the global prefix (`api/v1`), exactly as the controllers declare it (`<controller path>/<handler path>`).
 * level `ops` = kiorly_ops and kiorly_admin; level `admin` = kiorly_admin only. None of these routes returns a patient identifier.
 * ADD A ROUTE HERE ONLY AFTER CHECKING ITS RESPONSE FOR PATIENT IDENTIFIERS AND ITS EFFECT (money, flags and cross-product settings never belong here).
 * The plans maker-checker routes are listed below: kiorly_ops and kiorly_admin may propose a price (and withdraw their own proposal), never approve or reject one.
 */
export const KIORLY_ALLOW: readonly KiorlyRoute[] = [
  g('auth/me', 'ops', 'who am I (claims only)'),
  // provider directory
  g('admin/providers'),
  // join requests from the Kiorly site (leads): review work for ops, bulk export for admin
  g('admin/leads'), g('admin/leads/summary'), g('admin/leads/owners'), g('admin/leads/settings'), g('admin/leads/routing', 'ops', 'round-robin and reminder settings: read only (saving stays super_admin)'), g('admin/leads/:id'),
  { m: 'PATCH', path: 'admin/leads/:id', level: 'ops', note: 'status, owner, tags (isTest stays super_admin inside the service)' }, p('admin/leads/:id/notes'),
  g('admin/leads/export.csv', 'admin', 'decrypted contact details of many requests'),
  g('admin/leads/exports/download', 'admin', 'signed re-download of a prior leads export (TTL hours; audited)'),
  // DRAFT onboarding requests created by won join requests (reference only, no contact data, no patient identifier). Approve and reject stay super_admin (not listed).
  g('admin/lead-onboarding'), g('admin/lead-onboarding/:id'), { m: 'PATCH', path: 'admin/lead-onboarding/:id', level: 'ops' }, p('admin/lead-onboarding/by-lead/:leadId'),
  p('admin/lead-onboarding/:id/enrolment', 'admin', 'issue a new one-time enrolment code for an approved connected draft (same level as creating an enrolment code)'), p('admin/lead-onboarding/:id/submit'), p('admin/lead-onboarding/:id/cancel'), p('admin/lead-onboarding/:id/reopen'),
  // partner leads ("Talk to us")
  g('admin/partner-leads'), g('admin/partner-leads/funnel'), g('admin/partner-leads/unread'), g('admin/partner-leads/alerts'), p('admin/partner-leads/seen'),
  { m: 'PATCH', path: 'admin/partner-leads/:id', level: 'ops' }, p('admin/partner-leads/:id/notes'),
  // onboarding: import batches are READ only (their task and patient lookup routes carry patient data and stay refused)
  g('admin/onboarding/imports'), g('admin/onboarding/imports/:id'), g('admin/onboarding/imports/:id/audit'),
  // partner onboarding (connection requests): checks and review for ops; reject, go-live, pause, resume, rotation for admin; approve stays super_admin
  g('admin/onboarding/partners'), g('admin/onboarding/partners/:id'), g('admin/onboarding/partners/:id/audit'),
  p('admin/onboarding/partners/:id/run-checks'), p('admin/onboarding/partners/:id/steps/review_documents'), p('admin/onboarding/partners/:id/steps/verify_licence'),
  p('admin/onboarding/partners/:id/steps/fees'), p('admin/onboarding/partners/:id/request-changes'), p('admin/onboarding/partners/:id/request-approval'),
  p('admin/onboarding/partners/:id/reject', 'admin'), p('admin/onboarding/partners/:id/go-live', 'admin'), p('admin/onboarding/partners/:id/pause', 'admin'),
  p('admin/onboarding/partners/:id/resume', 'admin'), p('admin/onboarding/partners/:id/apply-rotation', 'admin'),
  g('admin/onboarding/enrolments'), p('admin/onboarding/enrolments', 'admin'), { m: 'DELETE', path: 'admin/onboarding/enrolments/:id', level: 'admin' },
  g('admin/onboarding/verification-updates'), g('admin/onboarding/verification-updates/:ref'), p('admin/onboarding/verification-updates/:ref/decide', 'admin'),
  // commission policy and rates: READ only (maker and checker stay super_admin)
  g('admin/commissions/capabilities'), g('admin/commissions/policy'), g('admin/commissions/policy/:market'), g('admin/commissions/rates/defaults'), g('admin/commissions/rates/orgs/:orgRef'),
  // fee statement per partner (aggregates, no patient)
  g('admin/fee-statements'),
  // Kiorly markets: READ only (launch, pause, disable, tax pack and approvals stay super_admin)
  g('admin/kiorly-markets'), g('admin/kiorly-markets/country-defaults'), g('admin/kiorly-markets/:id'), g('admin/kiorly-markets/:id/audit'), g('admin/kiorly-markets/:id/change-requests'),
  // plans on the Kiorly landing page: READ, and PROPOSE a price (preview, propose, list, withdraw your own). Approving or rejecting a price stays super_admin (a different one than the proposer)
  g('admin/kiorly-plans'), p('admin/kiorly-plans/prices/preview'), g('admin/kiorly-plans/proposals'), p('admin/kiorly-plans/proposals'), p('admin/kiorly-plans/proposals/:id/withdraw'),
  // Workstream C Commercial Management (Business)
  g('admin/internal/control-center/commercial-management/catalogue'),
  g('admin/internal/control-center/commercial-management/overview'),
  g('admin/internal/control-center/commercial-management/dental'),
  g('admin/internal/control-center/commercial-management/change-history'),
  g('admin/internal/control-center/commercial-management/lifecycle'),
  g('admin/internal/control-center/commercial-management/packages'),
  g('admin/internal/control-center/commercial-management/entitlements'),
  g('admin/internal/control-center/commercial-management/offers'),
  g('admin/internal/control-center/commercial-management/checkout-authority'),
  p('admin/internal/control-center/commercial-management/proposals', 'admin'),
  p('admin/internal/control-center/commercial-management/packages/actions', 'admin'),
  p('admin/internal/control-center/commercial-management/prices/validate', 'admin'),
  p('admin/internal/control-center/commercial-management/prices/simulate'),
  p('admin/internal/control-center/commercial-management/proposals/:id/withdraw', 'admin'),
  p('admin/internal/control-center/commercial-management/offers/validate', 'admin'),
  p('admin/internal/control-center/commercial-management/offers', 'admin'),
  { m: 'PATCH', path: 'admin/internal/control-center/commercial-management/offers/:id', level: 'admin' },
  p('admin/internal/control-center/commercial-management/offers/preview'),
  p('admin/internal/control-center/commercial-management/offers/:id/submit', 'admin'),
  p('admin/internal/control-center/commercial-management/offers/:id/withdraw', 'admin'),
  p('admin/internal/control-center/commercial-management/offers/:id/expire'),
  p('admin/internal/control-center/commercial-management/eligibility'),
  p('admin/internal/control-center/commercial-management/checkout-quote'),
  p('admin/internal/control-center/commercial-management/subscription-transition', 'admin'),
  // reference catalogues (ADR-063): national medicine list and lab tests are reference data without patient identifiers. READ for ops; MAKING an import (create, file, rediff, submit, cancel, rollback request) for kiorly_admin;
  // approve, reject and the export switch stay super_admin (not listed). Export of a catalogue is audited and licence-gated in the service.
  g('admin/reference-catalogues'), g('admin/reference-catalogues/imports/:id'), g('admin/reference-catalogues/imports/:id/issues'), g('admin/reference-catalogues/imports/:id/diff.csv'),
  g('admin/reference-catalogues/:kind/items'), g('admin/reference-catalogues/:kind/facets'), g('admin/reference-catalogues/:kind/items/:itemKey'), g('admin/reference-catalogues/:kind/imports'), g('admin/reference-catalogues/:kind/export.csv', 'admin'),
  { m: 'PUT', path: 'admin/reference-catalogues/imports/:id/file', level: 'admin', note: 'maker: upload the file of an import' }, p('admin/reference-catalogues/imports/:id/rediff', 'admin'), p('admin/reference-catalogues/imports/:id/submit', 'admin'), p('admin/reference-catalogues/imports/:id/cancel', 'admin'),
  p('admin/reference-catalogues/:kind/imports', 'admin'), p('admin/reference-catalogues/:kind/restore', 'admin'),
  // Customer Success Center (business workspace): organisation references and CS-owned state only, no patient identifiers. Ownership / CS dates and CSV export are admin.
  g('admin/internal/control-center/customer-success/overview'), g('admin/internal/control-center/customer-success/orgs/:orgRef'),
  g('admin/internal/control-center/customer-success/adoption'),
  g('admin/internal/control-center/customer-success/tasks'), p('admin/internal/control-center/customer-success/tasks'),
  { m: 'PATCH', path: 'admin/internal/control-center/customer-success/tasks/:id', level: 'ops' }, g('admin/internal/control-center/customer-success/reports/:kind'),
  { m: 'PUT', path: 'admin/internal/control-center/customer-success/orgs/:orgRef/account', level: 'admin', note: 'CS owner and CS-recorded renewal / trial dates' },
  g('admin/internal/control-center/customer-success/reports/:kind/export.csv', 'admin'),
  // OPS-03 Renewal & Retention (CS_RECORDED notes vs billing UNAVAILABLE; flag OFF by default)
  g('admin/internal/control-center/customer-success/renewals/overview'),
  g('admin/internal/control-center/customer-success/renewals/orgs/:orgRef'),
  g('admin/internal/control-center/customer-success/renewals/orgs/:orgRef/notes'),
  { m: 'POST', path: 'admin/internal/control-center/customer-success/renewals/orgs/:orgRef/notes', level: 'admin', note: 'CS-recorded lifecycle notes' },
  { m: 'PATCH', path: 'admin/internal/control-center/customer-success/renewals/notes/:id', level: 'admin' },
  { m: 'POST', path: 'admin/internal/control-center/customer-success/renewals/orgs/:orgRef/follow-ups', level: 'ops', note: 'authorized CS follow-up task' },
  g('admin/internal/control-center/customer-success/renewals/reports/:kind'),
  g('admin/internal/control-center/customer-success/renewals/reports/:kind/export.csv', 'admin'),
  // PROV Provider 360° (Business workspace): operational registry + profile; no clinical SoR. Bulk owner assign is admin.
  g('admin/internal/control-center/providers'),
  g('admin/internal/control-center/providers/saved-views'),
  { m: 'POST', path: 'admin/internal/control-center/providers/saved-views', level: 'ops' },
  { m: 'DELETE', path: 'admin/internal/control-center/providers/saved-views/:id', level: 'ops' },
  g('admin/internal/control-center/providers/saved-views/:id/results'),
  g('admin/internal/control-center/providers/analytics', 'ops'),
  { m: 'POST', path: 'admin/internal/control-center/providers/bulk', level: 'admin', note: 'governed bulk; no auto financial' },
  g('admin/internal/control-center/providers/exports/:id/download', 'admin'),
  g('admin/internal/control-center/providers/:orgRef/migration'),
  { m: 'POST', path: 'admin/internal/control-center/providers/:orgRef/migration/jobs', level: 'admin', note: 'R11-20 synthetic Migration Hub job request' },
  g('admin/internal/control-center/providers/:orgRef'),
  // R10-19 / R11-02 Activity policies (Business; assignment-preserving ABAC in service)
  g('admin/internal/control-center/activity-policies/defaults'),
  g('admin/internal/control-center/activity-policies'),
  p('admin/internal/control-center/activity-policies'),
  p('admin/internal/control-center/activity-policies/:id/activate', 'admin'),
  p('admin/internal/control-center/activity-policies/classify'),
  // R10-20 / R11-05 provider follow-ups (authoritative SoR facts on execution; no live messaging / financial mutation)
  g('admin/internal/control-center/provider-followups/rules'),
  g('admin/internal/control-center/provider-followups/runs'),
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/rules/seed', level: 'ops' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/rules', level: 'ops' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/rules/:id/enable', level: 'ops' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/rules/:id/disable', level: 'ops' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/rules/:id/pause', level: 'ops' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/rules/:id/resume', level: 'ops' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/simulate', level: 'ops', note: 'simulation only — no durable side effects' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/evaluate', level: 'ops', note: 'execution ignores client facts' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/runs/:id/approve', level: 'admin' },
  { m: 'POST', path: 'admin/internal/control-center/provider-followups/runs/:id/cancel', level: 'ops' },
  // R10-17 / R11-02 Provider acquisition CRM (Growth SoR; no PHI)
  g('admin/internal/control-center/provider-acquisition/prospects'),
  p('admin/internal/control-center/provider-acquisition/prospects'),
  p('admin/internal/control-center/provider-acquisition/prospects/import', 'admin'),
  g('admin/internal/control-center/provider-acquisition/prospects/:id'),
  { m: 'PATCH', path: 'admin/internal/control-center/provider-acquisition/prospects/:id', level: 'ops' },
  g('admin/internal/control-center/provider-acquisition/prospects/:id/duplicates'),
];

const norm = (s: string): string => s.split('/').filter(Boolean).join('/');
const key = (m: string, path: string): string => `${m} ${norm(path)}`;
const ALLOW = new Map(KIORLY_ALLOW.map((r) => [key(r.m, r.path), r.level]));

const METHODS: Record<number, KiorlyRoute['m']> = { [RequestMethod.GET]: 'GET', [RequestMethod.POST]: 'POST', [RequestMethod.PUT]: 'PUT', [RequestMethod.PATCH]: 'PATCH', [RequestMethod.DELETE]: 'DELETE' };

/** The route key of a handler (`GET admin/leads/:id`), read from the same decorators Nest routes by. Undefined for anything that is not a plain single-path route (refused for Kiorly roles). */
export function routeKeyOf(controller: object, handler: object): string | undefined {
  const cp = Reflect.getMetadata('path', controller) as unknown; const hp = Reflect.getMetadata('path', handler) as unknown; const m = METHODS[Reflect.getMetadata('method', handler) as number];
  if (!m || typeof cp !== 'string' || typeof hp !== 'string') return undefined;
  return key(m, `${cp}/${hp}`);
}

export type KiorlyDecision = { ok: true } | { ok: false; reason: 'MIXED' | 'REFUSED' };

/** The one decision function (the guard and the tests use it). `roles` must contain a Kiorly role. */
export function kiorlyDecision(roles: readonly string[], routeKey: string | undefined): KiorlyDecision {
  if (hasMixedRoles(roles)) return { ok: false, reason: 'MIXED' };
  if (scopedAllows(roles, routeKey)) return { ok: true }; // a Kiorly department role's own allow-list (internal-roles.ts)
  const level = routeKey ? ALLOW.get(routeKey) : undefined;
  if (!level) return { ok: false, reason: 'REFUSED' };
  if (!roles.includes(KIORLY_OPS_ROLE) && !roles.includes(KIORLY_ADMIN_ROLE)) return { ok: false, reason: 'REFUSED' }; // the ADR-062 list is for kiorly_ops / kiorly_admin only
  if (level === 'admin' && !roles.includes(KIORLY_ADMIN_ROLE)) return { ok: false, reason: 'REFUSED' };
  return { ok: true };
}

export const kiorlyLevelOf = (routeKey: string): KiorlyLevel | undefined => ALLOW.get(routeKey);
export const kiorlyRouteKey = key;
