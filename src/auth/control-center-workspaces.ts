/**
 * Kiorly Control Center — workspace tags for admin API routes and ops console paths.
 * Presentation filter only on the SPA; the API guard enforces the same map (fail closed).
 * Workspaces: global | marketplace | business.
 */
export type ControlWorkspace = 'global' | 'marketplace' | 'business';

export const CONTROL_WORKSPACES = ['global', 'marketplace', 'business'] as const;

/** Longest-prefix wins. Paths are without the `api/v1` prefix (same shape as routeKeyOf). */
const API_PREFIX: ReadonlyArray<readonly [string, ControlWorkspace]> = [
  // Global governance (flags/gates intentionally untagged: ownership is flagOwner console, not workspace)
  ['admin/products', 'global'],
  // Admin runtime endpoints (status, dependencies): platform runtime, permission runtime.read (src/admin-runtime). Longest prefix; nothing else lives here.
  ['admin/runtime', 'global'],
  ['admin/payments/control-center', 'global'],
  ['admin/payments/control-plane', 'global'],
  ['admin/insurance-control', 'global'],
  ['admin/audit-integrity', 'global'],
  ['admin/audit-log', 'global'],
  ['admin/comms', 'global'],
  ['admin/messaging', 'global'],
  ['admin/channel-config', 'global'],
  ['admin/channels', 'global'],
  ['admin/integrations', 'global'],
  ['admin/providers/config', 'global'],
  ['admin/internal/staff', 'global'],
  ['admin/internal/access-reviews', 'global'],
  ['admin/internal/legal', 'global'],
  // Longer prefix wins over admin/internal/control-center (global): marketplace patient accounts stay Marketplace-scoped.
  ['admin/internal/control-center/patient-accounts', 'marketplace'],
  ['admin/internal/control-center/customer-success', 'business'],
  ['admin/internal/control-center/customer-success/adoption', 'business'],
  // Workstream C Commercial Management (longer prefix before global control-center)
  ['admin/internal/control-center/commercial-management', 'business'],
  ['admin/internal/control-center/providers', 'business'],
  // R10-17/19/20 + R11-05: CRM / activity policies / follow-ups (Business workspace)
  ['admin/internal/control-center/provider-acquisition', 'business'],
  ['admin/internal/control-center/activity-policies', 'business'],
  ['admin/internal/control-center/provider-followups', 'business'],
  ['admin/internal/control-center', 'global'],
  // Identity steward surfaces only — patient/self identity routes are PUBLIC (admin-route-classification).

  ['identity/governance', 'global'],
  ['identity/migration', 'global'],
  ['identity/ops', 'global'],
  ['identity/practitioners', 'global'],
  ['identity/facilities', 'global'],
  ['identity/organizations', 'global'],
  ['identity/branches', 'global'],
  ['identity/workforce', 'global'],
  ['identity/records', 'global'],
  ['identity/resolve', 'global'],
  ['identity/units', 'global'],
  ['identity/disputes', 'global'],
  ['identity/registrations', 'global'],
  ['identity/mappings', 'global'],
  ['admin/empi', 'global'],
  ['admin/webhooks', 'global'],
  // Marketplace
  ['admin/growth', 'marketplace'],
  ['admin/bookings', 'marketplace'],
  ['admin/moderation', 'marketplace'],
  ['admin/reviews', 'marketplace'],
  ['admin/feedback', 'marketplace'],
  ['admin/liquidity', 'marketplace'],
  ['admin/safety', 'marketplace'],
  ['admin/held-deposits', 'marketplace'],
  ['admin/home-gate', 'marketplace'],
  ['admin/availability', 'marketplace'],
  ['admin/acquisition', 'marketplace'],
  ['admin/care-hub', 'marketplace'],
  ['admin/medical-travel', 'marketplace'],
  ['admin/continuity', 'marketplace'],
  ['admin/resolution', 'marketplace'],
  ['admin/reliability', 'marketplace'],
  ['admin/policy', 'marketplace'],
  ['admin/waitlist', 'marketplace'],
  ['admin/passport-scale', 'marketplace'],
  ['admin/passport-v2', 'marketplace'], // PASSPORT V2 (all groups share this one prefix line)
  ['admin/passport-v3', 'marketplace'], // PASSPORT V3 (all groups share this one prefix line; g5 app growth)
  ['admin/passport-v2/hub', 'marketplace'], // V2 g1 s21
  ['admin/home-visits', 'marketplace'],
  ['admin/qualification', 'marketplace'],
  ['admin/complaints', 'marketplace'],
  ['admin/provider-signals', 'marketplace'],
  // Business (Kiorly for Business)
  ['admin/kiorly-markets', 'business'],
  ['admin/kiorly-plans', 'business'],
  ['admin/kiorly-offers', 'business'],
  // Platform status page events (ops console; not product-workspace isolated)
  ['admin/status', 'global'],
  ['admin/providers', 'business'],
  ['admin/orders', 'business'],
  ['admin/onboarding', 'business'],
  ['admin/lead-onboarding', 'business'],
  ['admin/leads', 'business'],
  ['admin/partner-leads', 'business'],
  ['admin/partner-onboarding', 'business'],
  ['admin/partners', 'business'],
  ['admin/reference-catalogues', 'business'],
  ['admin/lab-facilities', 'business'],
  ['admin/lab', 'business'],
  ['admin/imaging', 'business'],
  ['admin/pharmacy', 'business'],
  ['admin/provider-ops', 'business'],
  ['admin/provider-provisioning', 'business'],
  ['admin/provider-success', 'business'],
  ['admin/provider-domains', 'business'], // PROVIDER DOMAINS V5-A: registry, publication, entitlement hooks, bindings
  ['admin/provider-subdomains', 'business'], // PROVIDER SUBDOMAIN LIFECYCLE V7: reviews, sweep, closed-site release

  ['admin/onboarding-kpis', 'business'],
  ['admin/rx-relay', 'business'],
  ['admin/fee-statements', 'business'],
  ['admin/provisioning', 'business'],
  ['admin/enterprise-onboarding', 'business'],
  ['admin/organisations', 'business'],
  // Shared money / platform ops — global governance for workspace deny
  ['admin/commissions', 'global'],
  // Marketplace commission rules and accruals belong to the Marketplace console (finance scope MARKETPLACE_FINANCE).
  ['admin/commissions/marketplace', 'marketplace'],
  ['admin/finance', 'global'],
  ['admin/pay-ops', 'global'],
  ['admin/payments', 'global'],
  ['admin/payouts', 'global'],
  ['admin/reconciliation', 'global'],
  ['admin/revenue-assurance', 'global'],
  ['admin/seo-settings', 'global'],
  ['admin/internal', 'global'],
  ['admin/operations', 'global'],
  ['admin/outbox', 'global'],
  ['admin/automation', 'global'],
  ['admin/circuits', 'global'],
  ['admin/messages', 'global'],
  ['admin/dashboard-layouts', 'global'],
  ['admin/provider-adapters', 'global'],
  ['admin/integrations-center', 'global'],
  // auth/me is PUBLIC (patient + staff) — see admin-route-classification.ts; do not tag as Global admin.
];

/** Ops console path prefixes → workspace (mirrors NAV). */
export const OPS_PATH_WORKSPACE: ReadonlyArray<readonly [string, ControlWorkspace]> = [
  // /flags untagged — product supers open it from Marketplace or Business (ownership is flagOwner)
  // /control-center/calendar untagged — SHARED shell; assignment ABAC filters events; product supers must open it from their workspace
  ['/pay-control', 'global'],
  ['/integrations', 'global'],
  ['/identity-governance', 'global'],
  ['/identity', 'global'],
  ['/comms', 'global'],
  ['/staff', 'global'],
  ['/access-review', 'global'],
  ['/insurance-control', 'global'],
  ['/channels-config', 'global'],
  ['/operations', 'global'],
  ['/automation', 'global'],
  ['/outbox', 'global'],
  ['/seo', 'global'],
  ['/finance', 'global'],
  ['/commissions', 'global'],
  ['/commission-policy', 'global'],
  ['/pay-ops', 'global'],
  ['/payments-connection', 'global'],
  ['/reconciliation', 'global'],
  ['/revenue-assurance', 'global'],
  ['/support-lookup', 'global'],
  ['/home', 'global'],
  ['/executive', 'global'],
  ['/queues', 'global'],
  ['/control-center/migration', 'global'],
  ['/control-center/approvals', 'global'],
  ['/control-center/search', 'global'],
  ['/control-center/permissions', 'global'],
  ['/control-center/support', 'global'],
  ['/control-center/patient-accounts', 'marketplace'],
  ['/control-center/customer-success', 'business'],
  ['/control-center/renewals', 'business'],
  ['/control-center/customer-success/adoption', 'business'],
  ['/control-center/commercial-management', 'business'],
  ['/control-center/providers', 'business'],
  ['/control-center/provider-acquisition', 'business'],
  ['/control-center/activity-policies', 'business'],
  ['/control-center/provider-followups', 'business'],
  ['/control-center/jit', 'global'],
  // CMS-01..03 independently governed content workspaces (longest-prefix wins)
  ['/control-center/content/marketplace', 'marketplace'],
  ['/control-center/content/business', 'business'],
  ['/control-center/content', 'global'],
  ['/control-center/health', 'global'],
  ['/control-center/compliance', 'global'],
  ['/control-center/commercial', 'global'],
  ['/control-center/audit', 'global'],
  ['/control-center/identity-providers', 'global'],
  ['/control-center/reporting', 'global'],
  ['/control-center/unit-economics', 'global'],
  ['/control-center/passport-shadow', 'global'],
  ['/bookings', 'marketplace'],
  ['/moderation', 'marketplace'],
  ['/reviews', 'marketplace'],
  ['/liquidity', 'marketplace'],
  ['/safety', 'marketplace'],
  ['/held-deposits', 'marketplace'],
  ['/home-gate', 'marketplace'],
  ['/availability', 'marketplace'],
  ['/acquisition', 'marketplace'],
  ['/growth', 'marketplace'],
  ['/growth-analytics', 'marketplace'],
  ['/resolution', 'marketplace'],
  ['/reliability', 'marketplace'],
  ['/qualification', 'marketplace'],
  ['/providers', 'business'],
  ['/orders', 'business'],
  ['/onboarding', 'business'],
  ['/partner-onboarding', 'business'],
  ['/partner-leads', 'business'],
  ['/leads', 'business'],
  ['/kiorly-markets', 'business'],
  ['/kiorly-plans', 'business'],
  ['/reference-catalogues', 'business'],
  ['/lab-facilities', 'business'],
  ['/provider-ops', 'business'],
  ['/provider-success', 'business'],
  ['/onboarding-kpis', 'business'],
  ['/fees', 'business'],
  ['/rx-relay', 'business'],
  ['/imaging-links', 'business'],
  ['/lab-result-holds', 'business'],
  ['/messaging', 'business'],
  ['/policy', 'marketplace'],
  // Stable workspace entry routes of the single admin origin (D-admin-single-origin); the path selects the view, authority stays with the API guard.
  ['/global', 'global'],
  ['/marketplace', 'marketplace'],
  ['/business', 'business'],
];

function longestPrefix(path: string, table: ReadonlyArray<readonly [string, ControlWorkspace]>): ControlWorkspace | undefined {
  const p = path.startsWith('/') ? path : `/${path}`;
  const bare = p.replace(/^\/+/, '');
  let best: ControlWorkspace | undefined;
  let bestLen = -1;
  for (const [prefix, ws] of table) {
    const pref = prefix.replace(/^\/+/, '');
    const hit =
      bare === pref ||
      bare.startsWith(`${pref}/`) ||
      bare.startsWith(pref) && (pref.endsWith('/') || bare.length === pref.length || bare[pref.length] === '/');
    // Prefer explicit startsWith on normalised forms
    const ok =
      bare === pref ||
      bare.startsWith(pref.endsWith('/') ? pref : `${pref}/`) ||
      (pref.endsWith('/') && bare.startsWith(pref));
    if ((ok || hit) && pref.length > bestLen) {
      // Tighten: only accept if bare === pref or bare starts with pref + '/' or pref ends with /
      if (bare === pref || bare.startsWith(pref.endsWith('/') ? pref : `${pref}/`) || (pref.endsWith('/') && bare.startsWith(pref))) {
        best = ws;
        bestLen = pref.length;
      }
    }
  }
  return best;
}

/** Workspace for an API route key (`admin/flags`, `identity/records/...`). Undefined → fail closed at guard when enforcement is on. */
export function workspaceForApiRoute(routePath: string | undefined): ControlWorkspace | undefined {
  if (!routePath) return undefined;
  const bare = routePath.split('/').filter(Boolean).join('/');
  let best: ControlWorkspace | undefined;
  let bestLen = -1;
  for (const [prefix, ws] of API_PREFIX) {
    const pref = prefix.replace(/\/$/, '');
    if (bare === pref || bare.startsWith(`${pref}/`) || (prefix.endsWith('/') && bare.startsWith(prefix.replace(/\/$/, '') + '/'))) {
      if (pref.length > bestLen) {
        best = ws;
        bestLen = pref.length;
      }
    }
  }
  return best;
}

export function workspaceForOpsPath(pathname: string): ControlWorkspace | undefined {
  const p = pathname.startsWith('/') ? pathname : `/${pathname}`;
  let best: ControlWorkspace | undefined;
  let bestLen = -1;
  for (const [prefix, ws] of OPS_PATH_WORKSPACE) {
    if ((p === prefix || p.startsWith(`${prefix}/`)) && prefix.length > bestLen) {
      best = ws;
      bestLen = prefix.length;
    }
  }
  return best;
}

/** Ops nav paths that must appear in OPS_PATH_WORKSPACE (drift test). */
export const REQUIRED_OPS_PATHS: readonly string[] = OPS_PATH_WORKSPACE.map(([p]) => p);
