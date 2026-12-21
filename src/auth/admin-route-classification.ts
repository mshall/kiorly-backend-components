/**
 * Control Center administrative route classification (fail-closed).
 * GLOBAL | MARKETPLACE | BUSINESS | SHARED | PUBLIC
 * Unknown admin surfaces must not proceed as if authorized.
 */
import { workspaceForApiRoute, type ControlWorkspace } from './control-center-workspaces';

export type AdminRouteClass = 'GLOBAL' | 'MARKETPLACE' | 'BUSINESS' | 'SHARED' | 'PUBLIC';

export type AdminRouteClassification = {
  class: AdminRouteClass;
  workspace?: ControlWorkspace;
  /** Why SHARED/PUBLIC is exempt from workspace isolation (required when class is SHARED|PUBLIC). */
  policy?: string;
};

/** Prefixes that are never Control Center admin surfaces (patient/product/public). */
const PUBLIC_PREFIXES = [
  'auth/', // Passport session helpers; auth/me is patient+staff
  'auth/me',
  'health',
  'ready',
  'live',
  'markets',
  'search',
  'providers/public',
  'bookings/holds',
  'patient',
  'patients',
  'webhooks/',
  'widget',
  'public',
  'growth/public',
  'site',
  // Patient / professional self-service identity (not Control Center workspace-bound)
  'identity/me',
  'identity/claims',
  'identity/contexts',
  'identity/notices',
  'identity/relationships',
  'identity/credentials',
  'identity/account-disputes',
  'identity/authorize',
] as const;

/**
 * Explicit SHARED admin surfaces: classified but not workspace-isolated
 * (ownership uses flagOwner / @Roles / allow-lists — product supers must reach shell bootstrap).
 */
export const SHARED_PREFIXES: ReadonlyArray<readonly [string, string]> = [
  ['admin/flags', 'flagOwner console (marketplace vs business product families)'],
  ['admin/gates', 'flagOwner / launch-gate console'],
  ['admin/actors/resolve', 'read-only display names for audit actors; ops-only, internal staff display name only'],
  ['admin/approvals', 'internal approval tickets for launch gates; flagOwner console ownership per flag, super admin + MFA step-up to create or revoke'],
  ['admin/organisations/options', 'read-only organisation picker for flag scope selects; ops-only, no contacts or registration numbers'],
  ['admin/feature-flags', 'flagOwner console'],
  ['admin/content-translations', 'fr/es translation review workflow (maker-checker); no PHI, text only'],
  ['admin/internal/me', 'shell bootstrap for every Control Center seat'],
  ['admin/internal/help', 'permission-aware Help Center: every seat may ask, each article is authorized per request from effective seats (help-authz.ts); documentation grants no operational authority; no PHI'],
  ['admin/internal/dashboards', 'shell dashboard catalogue; filtered by role allow-lists'],
  // Support desk is cross-product; row-level productScope + market filters enforce isolation (control-center-tickets.ts).
  ['admin/internal/control-center/support-tickets', 'support tickets: SHARED shell; productScope+market ABAC on each row'],
  // Guest support queue + market support policy (OpsOnly); not workspace-isolated product admin.
  ['admin/support', 'guest support queue + support policy; OpsOnly; no PHI clinical history'],
  // Masked ref lookup is used by marketplace support and Business kiorly_support (allow-list); never PHI.
  ['admin/internal/support/lookup', 'masked support lookup; product family via roles/allow-list; no PHI'],
  // Commission governance reads for Marketplace and Business finance seats. Isolation is the finance scope (finance-scopes.ts): GLOBAL_FINANCIAL_GOVERNANCE
  // read for product seats; every write needs GLOBAL_FINANCIAL_GOVERNANCE:write AND the super_admin maker-checker @Roles, which product supers never satisfy here.
  ['admin/commissions/policy', 'finance governance read (COM-3 policy); writes break-glass maker-checker + FinanceScopeGuard'],
  ['admin/commissions/rates', 'finance governance read (COM-2 rates); writes break-glass maker-checker + FinanceScopeGuard'],
  ['admin/commissions/capabilities', 'caller\'s own commission capability flags; @Roles / allow-lists decide'],
  // Longest-prefix SHARED before admin/internal/control-center → GLOBAL
  ['admin/internal/control-center/audit-events', 'Audit Center search; scoped by product/country; allow-list redaction'],
  ['admin/internal/control-center/admin-search', 'permission-aware admin search; categories gated by role; ticketScope ABAC; no PHI'],
  // ENT-03/04 Unified Reporting + Secure Export: SHARED shell; per-domain workspace + export auth in the service
  ['admin/internal/control-center/reporting', 'Unified Reporting Center + Secure Export; domain ABAC; flag OFF by default; no warehouse'],
  ['admin/internal/control-center/calendar', 'R11-21 Unified Business Calendar; live aggregation; assignment-preserving ABAC; flag OFF by default; no second calendar SoR'],
  ['admin/internal/control-center/enterprise-ops', 'WS4 enterprise operations (CLOSE-028..036); per-domain env flags + service ABAC; governed-action maker-checker'],
  ['admin/internal/control-center/exceptions', 'Executive exception feed; SHARED shell so marketplace/business leadership seats reach their own feed; per-feed role, queue visibility (canSeeQueue incl. workspace) and market seats are enforced in the service; read-only; flag control_center.exception_feed_v1 OFF by default'],
  // CMS-01..11 Enterprise CMS: SHARED shell so Marketplace/Business seats reach the hub; surface ABAC (CMS-10) in control-center-cms-publish
  ['admin/internal/control-center/cms', 'Enterprise CMS content hub; SHARED shell; marketplace/business/shared surface ABAC; flag OFF by default; not a second CMS'],
];

function barePath(routePath: string): string {
  return routePath.replace(/^\//, '').split('?')[0] ?? '';
}

function startsWithPrefix(bare: string, prefix: string): boolean {
  const pref = prefix.replace(/\/$/, '');
  return bare === pref || bare.startsWith(`${pref}/`) || bare.startsWith(pref);
}

/** True when the path is an administrative surface that must be classified. */
export function isAdministrativeSurface(routePath: string | undefined): boolean {
  if (!routePath) return false;
  const bare = barePath(routePath);
  if (!bare) return false;
  if (PUBLIC_PREFIXES.some((p) => startsWithPrefix(bare, p))) return false;
  return bare.startsWith('admin/') || bare.startsWith('identity/');
}

/**
 * Classify a route path (without HTTP method). Returns PUBLIC for non-admin,
 * SHARED for explicitly shared admin, workspace classes from the prefix map,
 * or null when an administrative surface is unclassified (fail closed).
 */
export function classifyAdminRoute(routePath: string | undefined): AdminRouteClassification | null {
  if (!routePath) return null;
  const bare = barePath(routePath);
  if (!bare) return { class: 'PUBLIC', policy: 'empty-path' };

  if (PUBLIC_PREFIXES.some((p) => startsWithPrefix(bare, p))) {
    return { class: 'PUBLIC', policy: 'non-admin surface' };
  }

  for (const [prefix, policy] of SHARED_PREFIXES) {
    if (startsWithPrefix(bare, prefix)) return { class: 'SHARED', policy };
  }

  if (!isAdministrativeSurface(bare)) {
    return { class: 'PUBLIC', policy: 'non-admin surface' };
  }

  const ws = workspaceForApiRoute(bare);
  if (ws === 'global') return { class: 'GLOBAL', workspace: ws };
  if (ws === 'marketplace') return { class: 'MARKETPLACE', workspace: ws };
  if (ws === 'business') return { class: 'BUSINESS', workspace: ws };

  // Administrative but missing from the workspace map → fail closed
  return null;
}

export function adminClassToWorkspace(c: AdminRouteClass): ControlWorkspace | undefined {
  if (c === 'GLOBAL') return 'global';
  if (c === 'MARKETPLACE') return 'marketplace';
  if (c === 'BUSINESS') return 'business';
  return undefined;
}

/**
 * Normalize an Express/Fastify request path to the same bare shape as routeKeyOf
 * (no leading slash, no `api/v1` prefix, no query string).
 */
export function bareAdminPathFromRequest(raw: string | undefined | null): string {
  if (!raw) return '';
  let p = String(raw).split('?')[0] ?? '';
  p = p.replace(/^\/+/, '');
  if (p.startsWith('api/v1/')) p = p.slice('api/v1/'.length);
  else if (p === 'api/v1') p = '';
  return p.replace(/^\/+/, '');
}

/**
 * When Nest metadata has no routeKey, still fail closed for administrative HTTP paths.
 * Non-admin / empty paths remain open (patient/product traffic must not break).
 * Returns the bare path that should be denied, or null when the request may proceed.
 */
export function missingRouteKeyDenialPath(rawRequestPath: string | undefined | null): string | null {
  const bare = bareAdminPathFromRequest(rawRequestPath);
  if (!bare) return null;
  if (!isAdministrativeSurface(bare)) return null;
  return bare;
}
