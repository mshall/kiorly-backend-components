/**
 * Control Center admin search — category allow-lists (pure).
 * Authorization is decided before any result is returned; clients cannot widen categories.
 */

export const ADMIN_SEARCH_CATEGORIES = [
  'reference',
  'partners',
  'staff',
  'tickets',
  'leads',
] as const;
export type AdminSearchCategory = (typeof ADMIN_SEARCH_CATEGORIES)[number];

const PLATFORM = new Set(['platform_owner', 'super_admin']);

/** Categories a principal may query. Unknown roles → reference only (still masked). */
export function adminSearchCategoriesForRoles(roles: readonly string[]): AdminSearchCategory[] {
  if (roles.some((r) => PLATFORM.has(r))) return [...ADMIN_SEARCH_CATEGORIES];
  const out = new Set<AdminSearchCategory>(['reference']);
  if (roles.some((r) =>
    r === 'ops_admin' || r === 'marketplace_super_admin' || r === 'support' || r === 'growth_admin'
    || r === 'sales' || r === 'marketing'
  )) {
    out.add('partners');
    out.add('leads');
    out.add('tickets');
  }
  if (roles.some((r) => r === 'business_super_admin' || r.startsWith('kiorly_'))) {
    out.add('partners');
    out.add('leads');
    out.add('tickets');
  }
  if (roles.some((r) => r === 'hr' || r === 'kiorly_hr' || r === 'ops_admin' || r === 'marketplace_super_admin' || r === 'business_super_admin')) {
    out.add('staff');
  }
  if (roles.some((r) => r === 'finance' || r === 'kiorly_finance' || r === 'legal' || r === 'kiorly_legal')) {
    out.add('tickets');
  }
  return ADMIN_SEARCH_CATEGORIES.filter((c) => out.has(c));
}

export function assertAdminSearchCategory(
  roles: readonly string[],
  requested: string | undefined,
): AdminSearchCategory | 'all' {
  const allowed = adminSearchCategoriesForRoles(roles);
  if (!requested || requested === 'all') return 'all';
  if (!(ADMIN_SEARCH_CATEGORIES as readonly string[]).includes(requested)) {
    return 'all';
  }
  if (!allowed.includes(requested as AdminSearchCategory)) {
    throw Object.assign(new Error('FORBIDDEN_SEARCH_CATEGORY'), {
      code: 'FORBIDDEN_SEARCH_CATEGORY',
      allowed,
      requested,
    });
  }
  return requested as AdminSearchCategory;
}

/** Normalize query: strip control chars; refuse obvious patient identifiers (phone/national-id shaped). */
export function normalizeAdminSearchQuery(raw: string): { ok: true; q: string } | { ok: false; reason: string } {
  const q = String(raw ?? '').trim().slice(0, 64);
  if (q.length < 2) return { ok: false, reason: 'QUERY_TOO_SHORT' };
  // Refuse digit-only queries that look like phone / national id (no PHI fishing).
  if (/^\+?\d[\d\s-]{7,}$/.test(q)) return { ok: false, reason: 'IDENTIFIER_NOT_ALLOWED' };
  if (!/^[A-Za-z0-9_@.\-\s]+$/.test(q)) return { ok: false, reason: 'QUERY_INVALID' };
  return { ok: true, q };
}
