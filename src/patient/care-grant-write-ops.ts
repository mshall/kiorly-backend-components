import { badRequest } from '../common/errors';

/**
 * Q-308 (C10 S3a, coordinator ruling `20261228T0925Z`): closed input contracts and narrow answers of the two `CareFamilyGrant`
 * owner write commands of the existing `patient-identity` port (`updateCareFamilyGrantScopes`, `revokeCareFamilyGrant`).
 * Family rules match `profile-write-ops.ts` / `dependant-write-ops.ts`:
 * - closed key sets; wrong shape, unknown keys or bad types are `400 INVALID_INPUT` before any query; static messages, no sent value echoed;
 * - no caller `where`/`data`/`select`; `sub` is a non-blank string of at most 200 characters exactly as sent; `grantId` is a safe opaque id;
 * - scope domain values are the 8 continuity timeline categories (same list MP `timeline.core` `CATEGORIES` used before the move):
 *   empty list -> legacy `400 SCOPES_REQUIRED`, unknown string -> legacy `400 SCOPE_UNKNOWN`, duplicates collapsed in first-seen order
 *   (legacy `validateGrantRequest` `new Set` behaviour);
 * - answers carry only the boolean result, the opaque `grantId` and (for scope update) the `scopes` category names — never `ownerSub`,
 *   `memberSub`, `status`, timestamps or row data. `RecordAccessEvent` is MARKETPLACE-owned and is NOT written here (caller keeps its local audit).
 */
export const GRANT_SCOPE_CATEGORIES = ['VISITS', 'CARE_PLANS', 'RESULTS', 'IMAGING', 'PRESCRIPTIONS', 'DISPENSING', 'RECEIPTS', 'FOLLOW_UPS'] as const;
export type GrantScopeCategory = (typeof GRANT_SCOPE_CATEGORIES)[number];

export const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const MAX_SUB = 200;

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const bad = (rule: string) => badRequest('INVALID_INPUT', rule);
const closedKeys = (raw: Record<string, unknown>, allowed: readonly string[], what = 'input') => {
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) throw bad(`${what} keys are not the closed set`);
};
const subOf = (raw: Record<string, unknown>): string => {
  const sub = raw.sub;
  if (typeof sub !== 'string' || !sub.trim() || sub.length > MAX_SUB) throw bad('sub must be a non-blank string of at most 200 characters');
  return sub;
};
const grantIdOf = (v: unknown): string => {
  if (typeof v !== 'string' || !SAFE_ID.test(v)) throw bad('grantId must be 1 to 128 characters from A-Z a-z 0-9 _ . : -');
  return v;
};

export interface UpdateCareFamilyGrantScopesInput { sub: string; grantId: string; scopes: string[] }
export interface RevokeCareFamilyGrantInput { sub: string; grantId: string }
export interface UpdateCareFamilyGrantScopesAnswer { updated: true; grantId: string; scopes: string[] }
export interface RevokeCareFamilyGrantAnswer { revoked: boolean; grantId: string }

/** Scope update input `{ sub, grantId, scopes }` (`sub` is the grant owner). */
export function validateUpdateCareFamilyGrantScopesInput(raw: unknown): UpdateCareFamilyGrantScopesInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'grantId', 'scopes']);
  const sub = subOf(raw);
  const grantId = grantIdOf(raw.grantId);
  const s = raw.scopes;
  if (!Array.isArray(s)) throw bad('scopes must be an array');
  if (s.length === 0) throw badRequest('SCOPES_REQUIRED', 'Choose at least one record category');
  for (const v of s) if (typeof v !== 'string') throw bad('every scope must be a string');
  for (const v of s) if (!(GRANT_SCOPE_CATEGORIES as readonly string[]).includes(v)) throw badRequest('SCOPE_UNKNOWN', 'Unknown record category');
  return { sub, grantId, scopes: [...new Set(s)] };
}

/** Revoke input `{ sub, grantId }` (`sub` is the acting owner or member subject). */
export function validateRevokeCareFamilyGrantInput(raw: unknown): RevokeCareFamilyGrantInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'grantId']);
  return { sub: subOf(raw), grantId: grantIdOf(raw.grantId) };
}
