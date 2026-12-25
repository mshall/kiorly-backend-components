import type { accountingPeriod as ap } from '@kiorly/engines';
import type { PeriodRole } from './types';

/**
 * RBAC mapping onto the fixed engine role enum (design section 8). ONE table, fail closed: a role string that is not listed maps to nothing and holds no capability.
 * The strings are the adapter's input vocabulary (the host maps its principal's assignments to them); they are not statutory or country values.
 * Kiorly support never writes, approves or reads amounts, so a principal that carries a support role is SUPPORT whatever else it carries.
 */
export const PROVIDER_ROLE_MAP: Readonly<Record<string, PeriodRole>> = Object.freeze({
  provider_owner: 'OWNER',
  provider_finance_manager: 'FINANCE_MANAGER',
  provider_accountant: 'ACCOUNTANT',
  accountant_of_record: 'ACCOUNTANT_OF_RECORD',
  provider_branch_manager: 'BRANCH_MANAGER',
  provider_cashier: 'CASHIER',
  kiorly_support: 'SUPPORT',
});

/** Highest authority first. A principal holding several roles takes the first one in this order, except SUPPORT which always wins (never more privilege by combining). */
const PRIORITY: readonly PeriodRole[] = ['OWNER', 'FINANCE_MANAGER', 'ACCOUNTANT_OF_RECORD', 'ACCOUNTANT', 'BRANCH_MANAGER', 'CASHIER'];

export interface PeriodPrincipal { id: string; roles: readonly string[] }

/** The engine actor for a principal, or null when the principal has no mapped role (no capability). System jobs are the only SYSTEM actors and must be named `SYSTEM:<job>`. */
export function toPeriodActor(p: PeriodPrincipal | null | undefined, map: Readonly<Record<string, PeriodRole>> = PROVIDER_ROLE_MAP): ap.Actor | null {
  if (!p || typeof p.id !== 'string' || p.id.trim() === '') return null;
  if (p.id.startsWith('SYSTEM:')) return p.id.length > 'SYSTEM:'.length ? { id: p.id, role: 'SYSTEM' } : null;
  const mapped = (p.roles ?? []).map((r) => map[r]).filter((r): r is PeriodRole => !!r && r !== 'SYSTEM');
  if (mapped.includes('SUPPORT')) return { id: p.id, role: 'SUPPORT' };
  const role = PRIORITY.find((r) => mapped.includes(r));
  return role ? { id: p.id, role } : null;
}
