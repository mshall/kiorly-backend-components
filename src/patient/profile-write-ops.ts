import { badRequest } from '../common/errors';

/**
 * AH-C2 P12-11d: closed input contracts and the narrow answer projection of the four `PatientProfile` write commands of the
 * `patient-identity` port (design: Clinic `_docs/separation/AH_C2_P12_11D_OWNER_WRITE_TRANSACTION_DESIGN_2026-12-27.md`).
 *
 * Rules of the family, in one place:
 * - the input is a closed set of keys; unknown keys, wrong types and over-long strings are `400 INVALID_INPUT` before any query;
 * - no caller `where`/`data`/`select`; every value is bounded; messages are static and echo no sent value;
 * - `sub` follows the P12-11b read-op key rule (non-blank string, at most 200 characters, exactly as sent);
 * - the answers carry NO identifying or clinical value: only the caller's own `sub` / `dataRequestId`, `market` and `preferredLocale`
 *   (already named by `resolveSubject` / `profileFacts` and the port contract) and derived booleans (`created`, `updated`, `applied`,
 *   `completed`, `live = !deletedAt`, `profileComplete = !!(phone && nameEn)`). No name, phone, email, date of birth, gender, national id
 *   (value, ciphertext, hash or last 4), row id, timestamp or counter crosses the port in an answer.
 */
export const MAX_KEY = 200;
export const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** The durable W3 ledger key prefix; the row lives in the existing `KvState` table (zone ALL) in the owner database. */
export const NO_SHOW_LEDGER_PREFIX = 'patient-identity:no-show:';
export const noShowLedgerKey = (noShowId: string): string => `${NO_SHOW_LEDGER_PREFIX}${noShowId}`;

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const bad = (rule: string) => badRequest('INVALID_INPUT', rule);
/** The one lookup-key rule of the patient-identity ops: a non-blank string of at most 200 characters, EXACTLY as sent (no trim, no coercion). */
const keyOf = (v: unknown): string | undefined => (typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_KEY ? v : undefined);
const closedKeys = (raw: Record<string, unknown>, allowed: readonly string[], what = 'input') => {
  for (const k of Object.keys(raw)) if (!allowed.includes(k)) throw bad(`${what} keys are not the closed set`);
};
const optionalText = (raw: Record<string, unknown>, k: string, max: number): string | undefined => {
  const v = raw[k];
  if (v === undefined) return undefined;
  if (typeof v !== 'string' || v.length > max) throw bad(`${k} must be a string of at most ${max} characters`);
  return v;
};
const nullableText = (raw: Record<string, unknown>, k: string, max: number): string | null | undefined => {
  const v = raw[k];
  if (v === undefined || v === null) return v;
  if (typeof v !== 'string' || v.length > max) throw bad(`${k} must be a string of at most ${max} characters or null`);
  return v;
};

export interface ProfileSeed { sub: string; phone?: string; name?: string; locale?: string }
export interface ProfileSeedFields { phone?: string; name?: string; locale?: string }
/** The validated patch, same field names as the legacy `ProfileInput` (the service rules run on the owner unchanged). */
export interface ProfilePatch {
  market?: string; nameEn?: string | null; nameAr?: string | null;
  /** `null` clears the stored gender: `ProfileBody` is `@IsOptional() @IsIn(['MALE','FEMALE'])` so class-validator accepts null, and the legacy copy rule `i[k] !== undefined -> data[k] = i[k]` writes null. Any non-null value must be MALE or FEMALE. */
  gender?: 'MALE' | 'FEMALE' | null;
  preferredLocale?: string;
  email?: string | null; phone?: string | null; dateOfBirth?: string | null;
  /** `null`, `''` or whitespace-only clears BOTH nationalIdEnc and nationalIdHash to null (legacy only regex-checks a truthy nationalId); any other non-blank value must be 14 digits after trim or the owner refuses INVALID_NATIONAL_ID. */
  nationalId?: string | null;
}
export interface UpdateProfileInput { sub: string; principal?: ProfileSeedFields; patch: ProfilePatch }
export interface IncrementNoShowInput { sub: string; noShowId: string }
export interface PerformDeletionInput { sub: string; dataRequestId: string }

function seedFields(raw: Record<string, unknown>): ProfileSeedFields {
  const phone = optionalText(raw, 'phone', 32), name = optionalText(raw, 'name', 120), locale = optionalText(raw, 'locale', 35);
  return { ...(phone !== undefined ? { phone } : {}), ...(name !== undefined ? { name } : {}), ...(locale !== undefined ? { locale } : {}) };
}
const subOf = (raw: Record<string, unknown>): string => {
  const sub = keyOf(raw.sub);
  if (!sub) throw bad('sub must be a non-blank string of at most 200 characters');
  return sub;
};

/** W1 `ensureProfile` input: `{ sub, phone?, name?, locale? }` (the authenticated principal seed; closed). */
export function validateEnsureProfileInput(raw: unknown): ProfileSeed {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'phone', 'name', 'locale']);
  return { sub: subOf(raw), ...seedFields(raw) };
}

/** W2 `updateProfile` input: `{ sub, principal?: { phone?, name?, locale? }, patch: {...} }` (closed, bounded; gender MALE|FEMALE, or null to clear as legacy accepts). */
export function validateUpdateProfileInput(raw: unknown): UpdateProfileInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'principal', 'patch']);
  const sub = subOf(raw);
  let principal: ProfileSeedFields | undefined;
  if (raw.principal !== undefined) {
    if (!plain(raw.principal)) throw bad('principal must be a plain object');
    closedKeys(raw.principal, ['phone', 'name', 'locale'], 'principal');
    principal = seedFields(raw.principal);
  }
  const p = raw.patch;
  if (!plain(p)) throw bad('patch must be a plain object');
  const patch: ProfilePatch = {};
  for (const k of Object.keys(p)) {
    const v = p[k];
    switch (k) {
      case 'market':
        if (typeof v !== 'string' || v.length < 1 || v.length > 2) throw bad('market must be a string of 1 to 2 characters');
        patch.market = v; break;
      case 'nameEn': case 'nameAr': {
        const t = nullableText(p, k, 120); if (t !== undefined) patch[k] = t; break;
      }
      case 'gender':
        if (v !== null && v !== 'MALE' && v !== 'FEMALE') throw bad('gender must be MALE, FEMALE or null');
        patch.gender = v; break;
      case 'preferredLocale':
        if (typeof v !== 'string' || v.length < 1 || v.length > 35) throw bad('preferredLocale must be a non-empty string of at most 35 characters');
        patch.preferredLocale = v; break;
      case 'email': {
        const t = nullableText(p, k, 320); if (t !== undefined) patch.email = t; break;
      }
      case 'phone': {
        const t = nullableText(p, k, 32); if (t !== undefined) patch.phone = t; break;
      }
      case 'dateOfBirth': {
        const t = nullableText(p, k, 32); if (t !== undefined) patch.dateOfBirth = t; break;
      }
      case 'nationalId': {
        const t = nullableText(p, k, 64); if (t !== undefined) patch.nationalId = t; break;
      }
      default:
        throw bad('patch keys are not the closed set');
    }
  }
  return { sub, ...(principal !== undefined ? { principal } : {}), patch };
}

/** W3 `incrementNoShow` input: `{ sub, noShowId }`; `noShowId` is the caller's stable business id of ONE no-show occurrence. */
export function validateIncrementNoShowInput(raw: unknown): IncrementNoShowInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'noShowId']);
  const sub = subOf(raw);
  const id = raw.noShowId;
  if (typeof id !== 'string' || !SAFE_ID.test(id)) throw bad('noShowId must be 1 to 128 characters from A-Z a-z 0-9 _ . : -');
  return { sub, noShowId: id };
}

/** W4 `performDeletion` input: `{ sub, dataRequestId }`; the orchestrator generates the id once per logical deletion. */
export function validatePerformDeletionInput(raw: unknown): PerformDeletionInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'dataRequestId']);
  const sub = subOf(raw);
  const id = raw.dataRequestId;
  if (typeof id !== 'string' || !SAFE_ID.test(id)) throw bad('dataRequestId must be 1 to 128 characters from A-Z a-z 0-9 _ . : -');
  return { sub, dataRequestId: id };
}

/** The only profile row fields a write answer may use, all mapped to the narrow non-identifying projection below. */
export interface ProfileAnswerRow { sub?: unknown; market?: unknown; preferredLocale?: unknown; phone?: unknown; nameEn?: unknown; deletedAt?: unknown }
export interface ProfileCommandAnswer { sub: string; live: boolean; profileComplete: boolean; market?: string; preferredLocale?: string }

/**
 * The narrow projection of W1 and W2: the caller's own `sub`, two derived booleans already named by `profileFacts` / `resolveSubject`
 * (`live = !deletedAt`, `profileComplete = !!(phone && nameEn)`) and the two already-named contract values `market` / `preferredLocale`
 * when non-empty (same rule as N1 `profileFacts`). Nothing else leaves the owner: never `present()`.
 */
export function profileCommandAnswer(row: ProfileAnswerRow): ProfileCommandAnswer {
  const out: ProfileCommandAnswer = { sub: String(row.sub), live: !row.deletedAt, profileComplete: !!(row.phone && row.nameEn) };
  if (typeof row.market === 'string' && row.market) out.market = row.market;
  if (typeof row.preferredLocale === 'string' && row.preferredLocale) out.preferredLocale = row.preferredLocale;
  return out;
}
