/**
 * Paths that CONTROL_CENTER_ENABLED=false gates on the API.
 * Covers the Control Center programme prefix and the rest of `admin/internal/*`
 * (dashboards, staff, access-reviews, support lookup, legal seal).
 * `admin/internal/me` stays reachable so the ops shell can show disabled.
 * Product ops (`admin/bookings`, `admin/providers`, Pay, flags) stay up — use
 * the finer emergency capabilities, not the shell kill, for those.
 */
export function isControlCenterKillSwitchPath(routePath: string | undefined): boolean {
  if (!routePath) return false;
  const p = routePath.replace(/^\//, '').replace(/\/+$/, '');
  if (p === 'admin/internal/me' || p.startsWith('admin/internal/me/')) return false;
  if (p === 'admin/internal' || p.startsWith('admin/internal/')) return true;
  return p.includes('control-center/');
}
