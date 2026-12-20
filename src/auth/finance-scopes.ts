/**
 * Financial permission scopes (Control Center workstream D, 13 Dec 2026). Separates WHICH money a back-office token may touch, on top of `@Roles` (which department)
 * and the Control Center workspace tag (which product console). A scope is necessary, never sufficient: `FinanceScopeGuard` only ever refuses, it never grants a route.
 *
 *   MARKETPLACE_FINANCE          Kiorly marketplace money: marketplace commission rules and accruals, growth / rewards finance, corporate statements, surgical revenue assurance
 *   BUSINESS_FINANCE             Kiorly for Business money: partner fee statements (pharmacy / lab take)
 *   GLOBAL_FINANCIAL_GOVERNANCE  The one shared Pay ledger and its rails (PSP settings, settlement, reconciliation, payouts, disputes, matching, links, control plane)
 *                                and platform-wide commission governance (COM-1 collection ledger, COM-2 rates, COM-3 counsel sign-off / disclosure policy)
 *
 * Access is `read` (GET / HEAD) or `write` (every method). There is no second ledger: every scope reads and posts through Pay (`pay-public`) and the commission module.
 * The ops console mirrors both tables in apps/ops/src/lib/financeScopes.ts (finance-scopes.unit.spec.ts fails on drift).
 */
import { assignmentCoversProduct, isAssignmentEffective, type RoleAssignment } from './scoped-role-assignments';
export const FINANCE_SCOPES = ['MARKETPLACE_FINANCE', 'BUSINESS_FINANCE', 'GLOBAL_FINANCIAL_GOVERNANCE'] as const;
export type FinanceScope = (typeof FINANCE_SCOPES)[number];
export type FinanceAccess = 'read' | 'write';
export type FinanceGrant = Partial<Record<FinanceScope, FinanceAccess>>;

/**
 * API route prefix (without `api/v1`, as routeKeyOf builds it) → finance scope. Longest prefix wins; `null` carves a non-finance sub-tree out of a finance prefix.
 * A route that matches nothing is not a finance route and this table does not decide it.
 */
export const FINANCE_ROUTE_PREFIX: ReadonlyArray<readonly [string, FinanceScope | null]> = [
  ['admin/payments', 'GLOBAL_FINANCIAL_GOVERNANCE'],
  ['admin/payouts', 'GLOBAL_FINANCIAL_GOVERNANCE'],
  ['admin/reconciliation', 'GLOBAL_FINANCIAL_GOVERNANCE'],
  ['admin/commissions', 'GLOBAL_FINANCIAL_GOVERNANCE'],
  // Unit economics and manual cost lines (M-9): platform-wide cost and contribution figures, so governance scope; writes need :write and a different checker.
  ['admin/internal/control-center/unit-economics', 'GLOBAL_FINANCIAL_GOVERNANCE'],
  // Payment fraud review is a trust-and-safety act decided by support (PAY_FRAUD_REVIEW_ROLES), not a finance permission.
  ['admin/payments/fraud', null],
  ['admin/commissions/marketplace', 'MARKETPLACE_FINANCE'],
  ['ops/growth/finance', 'MARKETPLACE_FINANCE'],
  ['admin/growth/rewards/finance', 'MARKETPLACE_FINANCE'],
  ['admin/growth/rewards/finance.csv', 'MARKETPLACE_FINANCE'],
  ['admin/growth/corporate/accounts/:id/statement', 'MARKETPLACE_FINANCE'],
  ['revenue-assurance', 'MARKETPLACE_FINANCE'],
  // Partner, agency, clinician and patient faces of revenue assurance are decided by RaPolicyGuard and scoped to the caller's own records.
  ['revenue-assurance/partner', null],
  ['revenue-assurance/agency', null],
  ['revenue-assurance/clinician', null],
  ['revenue-assurance/my', null],
  ['admin/fee-statements', 'BUSINESS_FINANCE'],
];

const ALL_WRITE: FinanceGrant = { MARKETPLACE_FINANCE: 'write', BUSINESS_FINANCE: 'write', GLOBAL_FINANCIAL_GOVERNANCE: 'write' };

/**
 * Role → finance grant. A role not listed holds no finance scope (deny by default on every finance route).
 * - platform_owner / legacy super_admin: break-glass, every scope.
 * - ops_admin: every scope while the legacy broad roles keep cross-workspace access (LEGACY_BROAD_WORKSPACE_EXCEPTION in internal-roles.ts); retire with it.
 * - finance: the Marketplace-brand finance department: governance + marketplace money; never Business money. Held next to a Business-family role
 *   (only possible through JIT elevation), it contributes governance only (see financeGrantOf).
 * - Product supers and product finance: their own product's money, governance read-only.
 * - Department roles: only what their allow-lists already reach (marketplace commission drafts, commission rates / policy / capabilities reads, fee statements read).
 */
export const ROLE_FINANCE_GRANTS: Readonly<Record<string, FinanceGrant>> = {
  platform_owner: ALL_WRITE,
  super_admin: ALL_WRITE,
  ops_admin: ALL_WRITE,
  finance: { GLOBAL_FINANCIAL_GOVERNANCE: 'write', MARKETPLACE_FINANCE: 'write' },
  marketplace_super_admin: { MARKETPLACE_FINANCE: 'write', GLOBAL_FINANCIAL_GOVERNANCE: 'read' },
  business_super_admin: { BUSINESS_FINANCE: 'write', GLOBAL_FINANCIAL_GOVERNANCE: 'read' },
  kiorly_finance: { BUSINESS_FINANCE: 'write', GLOBAL_FINANCIAL_GOVERNANCE: 'read' },
  kiorly_ops: { BUSINESS_FINANCE: 'read', GLOBAL_FINANCIAL_GOVERNANCE: 'read' },
  kiorly_admin: { BUSINESS_FINANCE: 'read', GLOBAL_FINANCIAL_GOVERNANCE: 'read' },
  marketing: { MARKETPLACE_FINANCE: 'write', GLOBAL_FINANCIAL_GOVERNANCE: 'read' },
  growth_admin: { MARKETPLACE_FINANCE: 'write', GLOBAL_FINANCIAL_GOVERNANCE: 'read' },
  sales: { GLOBAL_FINANCIAL_GOVERNANCE: 'read' },
};

const BUSINESS_FAMILY = (r: string): boolean => r === 'business_super_admin' || r.startsWith('kiorly_');
const rank = (a: FinanceAccess | undefined): number => (a === 'write' ? 2 : a === 'read' ? 1 : 0);

/** The union of the finance grants of every role of a token. */
export function financeGrantOf(roles: readonly string[]): FinanceGrant {
  const business = roles.some(BUSINESS_FAMILY);
  const out: FinanceGrant = {};
  for (const r of roles) {
    let g = ROLE_FINANCE_GRANTS[r];
    if (!g) continue;
    if (r === 'finance' && business) g = { GLOBAL_FINANCIAL_GOVERNANCE: g.GLOBAL_FINANCIAL_GOVERNANCE };
    for (const s of FINANCE_SCOPES) if (rank(g[s]) > rank(out[s])) out[s] = g[s];
  }
  return out;
}

export const canFinance = (roles: readonly string[], scope: FinanceScope, access: FinanceAccess): boolean =>
  rank(financeGrantOf(roles)[scope]) >= rank(access);

/** `['MARKETPLACE_FINANCE:write', 'GLOBAL_FINANCIAL_GOVERNANCE:read']` for GET admin/internal/me. */
export const financeScopesOf = (roles: readonly string[]): string[] => {
  const g = financeGrantOf(roles);
  return FINANCE_SCOPES.filter((s) => g[s]).map((s) => `${s}:${g[s]}`);
};

const norm = (s: string): string => s.split('/').filter(Boolean).join('/');

/** Finance scope of an API route path (`admin/fee-statements`). Undefined = not a finance route. */
export function financeScopeForApiRoute(routePath: string | undefined): FinanceScope | undefined {
  if (!routePath) return undefined;
  const bare = norm(routePath);
  let best: FinanceScope | null | undefined; let bestLen = -1;
  for (const [prefix, scope] of FINANCE_ROUTE_PREFIX) {
    const pref = norm(prefix);
    if ((bare === pref || bare.startsWith(`${pref}/`)) && pref.length > bestLen) { best = scope; bestLen = pref.length; }
  }
  return best ?? undefined;
}

export const financeAccessForMethod = (method: string): FinanceAccess => (/^(GET|HEAD)$/i.test(method) ? 'read' : 'write');

export type FinanceDecision =
  | { ok: true; scope?: FinanceScope }
  | { ok: false; scope: FinanceScope; access: FinanceAccess; path: string };

/** The one decision function (FinanceScopeGuard and the tests use it). `routeKey` is `GET admin/fee-statements` (routeKeyOf). */
export function financeDecision(roles: readonly string[], routeKey: string | undefined): FinanceDecision {
  const m = routeKey?.match(/^(GET|HEAD|POST|PUT|PATCH|DELETE)\s+(.*)$/i);
  if (!m) return { ok: true };
  const path = norm(m[2]);
  const scope = financeScopeForApiRoute(path);
  if (!scope) return { ok: true };
  const access = financeAccessForMethod(m[1]);
  return canFinance(roles, scope, access) ? { ok: true, scope } : { ok: false, scope, access, path };
}

/** Finance route table as markdown for Docs/INTERNAL_ROLES.md (the unit test fails when the doc drifted). */
export function financeScopeTable(): string {
  const head = '| Role | MARKETPLACE_FINANCE | BUSINESS_FINANCE | GLOBAL_FINANCIAL_GOVERNANCE |\n|---|---|---|---|';
  const rows = Object.entries(ROLE_FINANCE_GRANTS).map(([r, g]) => `| \`${r}\` | ${FINANCE_SCOPES.map((s) => g[s] ?? '—').join(' | ')} |`);
  return [head, ...rows].join('\n');
}

/** Product a finance scope's money belongs to; GLOBAL_FINANCIAL_GOVERNANCE is not product-bound. */
export const FINANCE_SCOPE_PRODUCT: Readonly<Record<FinanceScope, 'marketplace' | 'business' | null>> = {
  MARKETPLACE_FINANCE: 'marketplace',
  BUSINESS_FINANCE: 'business',
  GLOBAL_FINANCIAL_GOVERNANCE: null,
};

/**
 * Roles whose seat is in force for this finance scope's product and the request's authorized market (CC-SUP-004).
 * Uses the same AuthUser.assignments the JWT guard evaluated — a `kiorly_finance` seat in AE never grants BUSINESS_FINANCE
 * on an EG request, and a role with no seat in force (revoked / expired / absent from the structured claim) grants nothing.
 */
export function financeRolesInContext(
  principal: { roles: readonly string[]; assignments?: readonly RoleAssignment[] | null },
  scope: FinanceScope,
  ctx: { market?: string | null; now?: Date } = {},
): string[] {
  if (!principal.assignments) return [...principal.roles];
  const market = (ctx.market ?? 'EG').trim().toUpperCase() || 'EG';
  const product = FINANCE_SCOPE_PRODUCT[scope];
  const now = ctx.now ?? new Date();
  const held = new Set(principal.roles);
  const out = new Set<string>();
  for (const a of principal.assignments) {
    if (!held.has(a.role) || !isAssignmentEffective(a, now)) continue;
    if (product && !assignmentCoversProduct(a, product)) continue;
    if (!a.countries.some((c) => c === '*' || c.trim().toUpperCase() === market)) continue;
    out.add(a.role);
  }
  return [...out];
}

/** financeDecision on the seats in force for the request (FinanceScopeGuard). Falls back to flat roles only when no seat list is attached. */
export function financeDecisionForPrincipal(
  principal: { roles: readonly string[]; assignments?: readonly RoleAssignment[] | null },
  routeKey: string | undefined,
  ctx: { market?: string | null; now?: Date } = {},
): FinanceDecision {
  const m = routeKey?.match(/^(GET|HEAD|POST|PUT|PATCH|DELETE)\s+(.*)$/i);
  const scope = m ? financeScopeForApiRoute(norm(m[2])) : undefined;
  if (!scope) return financeDecision(principal.roles, routeKey);
  return financeDecision(financeRolesInContext(principal, scope, ctx), routeKey);
}
