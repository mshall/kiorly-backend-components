/**
 * CLOSE-035 ENT-07 custom roles, delegation and access reviews (pure).
 */
export const FORBIDDEN_DELEGATION_ROLES = ['platform_owner', 'super_admin'] as const;
export const MAX_DELEGATION_DAYS = 30;

export function delegationWindow(until: Date, from = new Date()): { ok: true } | { ok: false; code: string; message: string } {
  const ms = until.getTime() - from.getTime();
  if (!Number.isFinite(ms) || ms <= 0) return { ok: false, code: 'WINDOW_INVALID', message: 'effectiveUntil must be in the future' };
  if (ms > MAX_DELEGATION_DAYS * 86_400_000) return { ok: false, code: 'WINDOW_TOO_LONG', message: `Delegations may not exceed ${MAX_DELEGATION_DAYS} days` };
  return { ok: true };
}

export function assertDelegatableRole(role: string): void {
  if ((FORBIDDEN_DELEGATION_ROLES as readonly string[]).includes(role)) {
    throw new Error('ROLE_NOT_DELEGATABLE');
  }
}