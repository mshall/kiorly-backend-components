import { badRequest } from '../common/errors';
import { birthDate, personName } from '../common/person-fields';

/**
 * AH-C2 P12-12d: closed input contracts, legacy-parity preparation and the durable-ledger helpers of the three `Dependant`
 * write commands of the `patient-identity` port (`addDependant`, `updateDependant`, `removeDependant`).
 * Design: Clinic `_docs/separation/AH_C2_P12_12D_DEPENDANT_WRITE_COMMANDS_DESIGN_2026-12-27.md`; family rules are those of
 * P12-11d (`_docs/separation/AH_C2_P12_11D_OWNER_WRITE_TRANSACTION_DESIGN_2026-12-27.md` section 3):
 * - the input is a closed set of keys; unknown keys, wrong types and over-long strings are `400 INVALID_INPUT` before any query;
 * - no caller `where`/`data`/`select`; every value is bounded; messages are static and echo no sent value;
 * - `sub` follows the P12-11b read-op key rule (non-blank string, at most 200 characters, exactly as sent);
 * - the answers carry NO identifying or clinical value: only the opaque `dependantId` of the row just written and the derived
 *   booleans `added` / `updated` / `removed`. No name, date of birth, gender, relationship, evidence, `expiresAt`, `deletedAt`,
 *   `guardianSub`, row `id` beyond the opaque dependant id, timestamp or counter crosses the port in an answer;
 * - the command INPUTS are the same fields the authenticated guardian already sends in the existing `POST /me/dependants`
 *   (`DependantBody`) and `PATCH /me/dependants/:id` (`DependantPatch`) bodies (plus the W1/W2 principal seed for the ensure-first
 *   step). They are not newly collected fields; they are validated at the owner, stored there, never echoed and never returned.
 *   The class question for command inputs (Kimi N-2) is recorded in the design note; wiring is a separate, gated step.
 */
export const MAX_KEY = 200;
export const MAX_NAME = 120;
export const MAX_DOB = 32;
export const MAX_EVIDENCE = 256;
export const MAX_RELATIONSHIP = 32;
/** Opaque ids (`dependantId`, and the `callId` of one logical add) are bounded to the safe alphabet. */
export const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
export const CALL_ID = /^[A-Za-z0-9_.:-]{1,80}$/;
export const DEPENDANT_RELATIONSHIPS = ['CHILD', 'PARENT', 'SPOUSE', 'OTHER'] as const;
export type DependantRelationship = (typeof DEPENDANT_RELATIONSHIPS)[number];
/** The age at which guardian access ends (`assertGuardian`, `guardianFacts` G1): `expiresAt = dateOfBirth + 18 years`. */
export const AGE_OF_MAJORITY = 18;
/** Durable add ledger prefix in the existing `KvState` table (zone ALL, owner database); value is `{ dependantId, at }` only. */
export const DEPENDANT_ADD_LEDGER_PREFIX = 'patient-identity:dependant-add:';
/** Unambiguous for any `sub`/`callId` pair: the key suffix is the JSON array `[sub, callId]`. */
export const dependantAddLedgerKey = (sub: string, callId: string): string => `${DEPENDANT_ADD_LEDGER_PREFIX}${JSON.stringify([sub, callId])}`;
/** The opaque dependant id remembered by an add ledger row, or undefined when the row is unreadable (never echoed). */
export function ledgerDependantId(row: { value?: unknown } | null | undefined): string | undefined {
  const v = row?.value as { dependantId?: unknown } | undefined;
  return typeof v?.dependantId === 'string' && v.dependantId.length > 0 && v.dependantId.length <= 128 ? v.dependantId : undefined;
}

const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const bad = (rule: string) => badRequest('INVALID_INPUT', rule);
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
const subOf = (raw: Record<string, unknown>): string => {
  const sub = keyOf(raw.sub);
  if (!sub) throw bad('sub must be a non-blank string of at most 200 characters');
  return sub;
};
const dependantIdOf = (v: unknown): string => {
  if (typeof v !== 'string' || !SAFE_ID.test(v)) throw bad('dependantId must be 1 to 128 characters from A-Z a-z 0-9 _ . : -');
  return v;
};

export interface PrincipalSeed { phone?: string; name?: string; locale?: string }
function principalOf(raw: Record<string, unknown>): PrincipalSeed | undefined {
  if (raw.principal === undefined) return undefined;
  if (!plain(raw.principal)) throw bad('principal must be a plain object');
  closedKeys(raw.principal, ['phone', 'name', 'locale'], 'principal');
  const phone = optionalText(raw.principal, 'phone', 32), name = optionalText(raw.principal, 'name', MAX_NAME), locale = optionalText(raw.principal, 'locale', 35);
  return { ...(phone !== undefined ? { phone } : {}), ...(name !== undefined ? { name } : {}), ...(locale !== undefined ? { locale } : {}) };
}

/** Fields accepted for a new dependant: the legacy `addDependant` input (`DependantBody` bounds + the four-value relationship). */
export interface NewDependantFields {
  nameEn: string;
  nameAr?: string | null;
  dateOfBirth: string;
  /** MALE, FEMALE or null (the DTO `@IsOptional() @IsIn(['MALE','FEMALE'])` lets null through and the column is nullable). */
  gender?: 'MALE' | 'FEMALE' | null;
  relationship: DependantRelationship;
  evidence?: string | null;
}
export interface AddDependantInput { sub: string; callId: string; principal?: PrincipalSeed; dependant: NewDependantFields }
/** The validated patch, same field names as the legacy `DependantPatch` input; semantic rules (`personName`) run on the owner. */
export interface DependantPatch {
  nameEn?: string;
  /** null clears (nullable column), '' stays '' (legacy `if (data.nameAr)` skips normalisation on a falsy value), a truthy value goes through `personName`. */
  nameAr?: string | null;
  /**
   * null clears (the DTO `@IsOptional()` lets null through and legacy copies it); absent leaves the stored value. The command
   * validator admits only 'MALE' | 'FEMALE' | null; the type is wider so the legacy in-process `updateDependant` (whose DTO field
   * is a string validated by class-validator) can share `prepareDependantPatch`.
   */
  gender?: string | null;
  /** `DependantPatch` has no `@IsIn` (legacy quirk): any bounded string is written as sent, never normalised. */
  relationship?: string;
}
export interface UpdateDependantInput { sub: string; dependantId: string; patch: DependantPatch }
export interface RemoveDependantInput { sub: string; dependantId: string }

/** `addDependant` input: `{ sub, callId, principal?, dependant: { nameEn, nameAr?, dateOfBirth, gender?, relationship, evidence? } }` (closed). */
export function validateAddDependantInput(raw: unknown): AddDependantInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'callId', 'principal', 'dependant']);
  const sub = subOf(raw);
  if (typeof raw.callId !== 'string' || !CALL_ID.test(raw.callId)) throw bad('callId must be 1 to 80 characters from A-Z a-z 0-9 _ . : -');
  const principal = principalOf(raw);
  const d = raw.dependant;
  if (!plain(d)) throw bad('dependant must be a plain object');
  closedKeys(d, ['nameEn', 'nameAr', 'dateOfBirth', 'gender', 'relationship', 'evidence'], 'dependant');
  if (typeof d.nameEn !== 'string' || d.nameEn.length > MAX_NAME) throw bad(`nameEn must be a string of at most ${MAX_NAME} characters`);
  const nameAr = nullableText(d, 'nameAr', MAX_NAME);
  if (typeof d.dateOfBirth !== 'string' || d.dateOfBirth.length > MAX_DOB) throw bad(`dateOfBirth must be a string of at most ${MAX_DOB} characters`);
  if (d.gender !== undefined && d.gender !== null && d.gender !== 'MALE' && d.gender !== 'FEMALE') throw bad('gender must be MALE, FEMALE or null');
  if (typeof d.relationship !== 'string' || !(DEPENDANT_RELATIONSHIPS as readonly string[]).includes(d.relationship)) throw bad('relationship must be CHILD, PARENT, SPOUSE or OTHER');
  const evidence = nullableText(d, 'evidence', MAX_EVIDENCE);
  const dependant: NewDependantFields = {
    nameEn: d.nameEn,
    ...(nameAr !== undefined ? { nameAr } : {}),
    dateOfBirth: d.dateOfBirth,
    ...(d.gender !== undefined ? { gender: d.gender as 'MALE' | 'FEMALE' | null } : {}),
    relationship: d.relationship as DependantRelationship,
    ...(evidence !== undefined ? { evidence } : {}),
  };
  return { sub, callId: raw.callId, ...(principal !== undefined ? { principal } : {}), dependant };
}

/** `updateDependant` input: `{ sub, dependantId, patch: { nameEn?, nameAr?, gender?, relationship? } }` (closed). */
export function validateUpdateDependantInput(raw: unknown): UpdateDependantInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'dependantId', 'patch']);
  const sub = subOf(raw);
  const dependantId = dependantIdOf(raw.dependantId);
  const p = raw.patch;
  if (!plain(p)) throw bad('patch must be a plain object');
  closedKeys(p, ['nameEn', 'nameAr', 'gender', 'relationship'], 'patch');
  const patch: DependantPatch = {};
  for (const k of Object.keys(p)) {
    const v = p[k];
    switch (k) {
      case 'nameEn':
        // non-null column: legacy would throw inside personName(null); the closed contract refuses null with 400 before any query
        if (typeof v !== 'string' || v.length > MAX_NAME) throw bad(`nameEn must be a string of at most ${MAX_NAME} characters`);
        patch.nameEn = v; break;
      case 'nameAr': {
        const t = nullableText(p, k, MAX_NAME); if (t !== undefined) patch.nameAr = t; break;
      }
      case 'gender':
        if (v !== null && v !== 'MALE' && v !== 'FEMALE') throw bad('gender must be MALE, FEMALE or null');
        patch.gender = v; break;
      case 'relationship':
        // non-null column: null is refused before any query; the value itself is not enum-checked on update (legacy DependantPatch)
        if (typeof v !== 'string' || v.length > MAX_RELATIONSHIP) throw bad(`relationship must be a string of at most ${MAX_RELATIONSHIP} characters`);
        patch.relationship = v; break;
      default:
        throw bad('patch keys are not the closed set');
    }
  }
  return { sub, dependantId, patch };
}

/** `removeDependant` input: `{ sub, dependantId }` (closed). */
export function validateRemoveDependantInput(raw: unknown): RemoveDependantInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  closedKeys(raw, ['sub', 'dependantId']);
  return { sub: subOf(raw), dependantId: dependantIdOf(raw.dependantId) };
}

/**
 * Legacy `addDependant` preparation, shared by the in-process method and the owner command (one rule, one place):
 * `birthDate`, `personName` for nameEn and for a truthy nameAr, `expiresAt = dateOfBirth + 18 years`, under-18 rule
 * `DEPENDANT_ADULT`. Runs AFTER the ensure-first step exactly as legacy does (a refusal may have ensured the profile).
 */
export function prepareNewDependant(i: NewDependantFields | { nameEn: string; nameAr?: string | null; dateOfBirth: string; gender?: string | null; relationship: string; evidence?: string | null }, now: Date): { nameEn: string; nameAr?: string | null; dateOfBirth: Date; gender?: string | null; relationship: string; evidence?: string | null; expiresAt: Date } {
  const dob = birthDate(i.dateOfBirth, now);
  const nameEn = personName(i.nameEn);
  const nameAr = i.nameAr ? personName(i.nameAr) : i.nameAr;
  const expiresAt = new Date(dob);
  expiresAt.setUTCFullYear(expiresAt.getUTCFullYear() + AGE_OF_MAJORITY);
  if (expiresAt <= now) throw badRequest('DEPENDANT_ADULT', 'Dependants must be under 18; adults create their own account (KA06)');
  return { nameEn, nameAr, dateOfBirth: dob, gender: i.gender, relationship: i.relationship, evidence: i.evidence, expiresAt };
}

/**
 * Legacy `updateDependant` normalisation, shared by the in-process method and the owner command: copy the present keys only,
 * `personName` for a present nameEn and for a truthy nameAr (so `nameAr: null` / `''` stay as sent and clear/empty the column).
 */
export function prepareDependantPatch(i: DependantPatch): DependantPatch {
  const data: DependantPatch = { ...i };
  if (data.nameEn !== undefined) data.nameEn = personName(data.nameEn);
  if (data.nameAr) data.nameAr = personName(data.nameAr);
  return data;
}

export interface AddDependantAnswer { added: boolean; dependantId: string }
export interface UpdateDependantAnswer { updated: true; dependantId: string }
export interface RemoveDependantAnswer { removed: boolean; dependantId: string }
