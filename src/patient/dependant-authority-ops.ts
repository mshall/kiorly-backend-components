/**
 * Q-718 (AH-C2 P12-12 F1/F5/F6/F7 dependant-side slice): owner-side dependant authority engine, authorised minor-name presentation and
 * the minimum booking-identity projection. Pure functions over a minimal `dependant` delegate, so the rules live once next to
 * `guardian-read-ops.ts`, `dependant-write-ops.ts` and `family-hub-core.ts` (same conditions: `guardianSub` match, soft-deleted excluded,
 * `expiresAt <= now` ends authority; a guardian is verified when the dependant row carries evidence; family permissions VIEW/BOOK/PAY/RESHARE
 * are separate booleans, unverified = VIEW only).
 *
 * What never crosses in any answer: the raw DOB-derived `expiresAt` date (flag F1), `dateOfBirth`, `evidence`, `guardianSub`, `deletedAt`,
 * `ipHash`, `nationalIdEnc` or any free field. Answers carry an opaque `dependantId`, derived status/permission booleans, reason codes, an
 * authorised resolved name with the relationship type (labels only) and, for an active verified guardian, the minimum booking identity
 * (resolved full name + gender). Unknown, wrong-guardian, soft-deleted and malformed rows produce one indistinguishable fail-closed answer.
 *
 * Fail closed: invalid input is refused 400 `INVALID_INPUT` before any read; a source failure rejects (never an empty or allow answer);
 * a row whose age cannot be derived (no usable `expiresAt` and no usable `dateOfBirth`) is treated as expired, never as an active guardian.
 * Synthetic data only in tests; no schema/migration/flag/deploy.
 */
import { ApiError, badRequest } from '../common/errors';
import { DEPENDANT_RELATIONSHIPS } from './dependant-write-ops';

export const DEPENDANT_LABELS_MAX = 100;
export const DEPENDANT_SUB_MAX = 200;
export const DEPENDANT_ID_MAX = 128;
export const DEPENDANT_RELATIONSHIP_MAX = 32;
export const DEPENDANT_GENDER_MAX = 32;
export const DEPENDANT_NAME_MAX = 120;

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const SAFE_SELECT = {
  authority: { id: true, guardianSub: true, deletedAt: true, evidence: true, expiresAt: true, dateOfBirth: true },
  booking: { id: true, guardianSub: true, deletedAt: true, evidence: true, expiresAt: true, dateOfBirth: true, nameEn: true, nameAr: true, gender: true },
  labels: { id: true, guardianSub: true, deletedAt: true, evidence: true, expiresAt: true, dateOfBirth: true, nameEn: true, nameAr: true, relationship: true },
} as const;

export type DependantAuthorityStatus = 'GUARDIAN_ACTIVE' | 'GUARDIAN_UNVERIFIED' | 'GUARDIAN_EXPIRED' | 'NOT_GUARDIAN';
export interface DependantPermissions { view: boolean; book: boolean; pay: boolean; reshare: boolean }
export interface DependantAuthorityAnswer {
  dependantId: string;
  authority: DependantAuthorityStatus;
  verified: boolean;
  permissions: DependantPermissions;
  reasonCodes: string[];
}
export interface DependantLabelItem { id: string; name: string; relationship: string | null }
export interface DependantLabelsAnswer { items: DependantLabelItem[] }
export interface DependantBookingIdentityAnswer {
  available: boolean;
  dependantId: string;
  fullName?: string;
  gender?: string | null;
  reasonCodes: string[];
}

export interface DependantAuthorityDelegate {
  findFirst(args: { where: Record<string, unknown>; select: Record<string, boolean> }): Promise<Record<string, unknown> | null>;
}
export interface DependantLabelsDelegate {
  findMany(args: { where: Record<string, unknown>; select: Record<string, boolean> }): Promise<Array<Record<string, unknown>>>;
}

const NONE: DependantPermissions = { view: false, book: false, pay: false, reshare: false };
const VIEW_ONLY: DependantPermissions = { view: true, book: false, pay: false, reshare: false };
const ALL: DependantPermissions = { view: true, book: true, pay: true, reshare: true };

const isPlain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
/** Source failures fail closed with a fixed 503 code and no cause (never echoes a row, subject or database message). */
async function fromSource<T>(fn: () => Promise<T>): Promise<T> {
  try { return await fn(); } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(503, 'DEPENDANT_OWNER_READ_UNAVAILABLE', 'Dependant owner read is unavailable'); }
}
/** Any hostile row getter/Proxy read error after the source resolves becomes the same fixed 503 (no raw message, no cause). */
function guardRow<T>(fn: () => T): T {
  try { return fn(); } catch (e) { if (e instanceof ApiError) throw e; throw new ApiError(503, 'DEPENDANT_OWNER_READ_UNAVAILABLE', 'Dependant owner read is unavailable'); }
}
const hasText = (v: unknown, max: number): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= max;

function pairInput(raw: unknown): { sub: string; dependantId: string } {
  try {
    if (!isPlain(raw)) throw badRequest('INVALID_INPUT', 'input must be a plain object');
    const o = raw;
    let keys: string[]; let sub: unknown; let dependantId: unknown;
    try { keys = Object.keys(o); sub = o.sub; dependantId = o.dependantId; } catch { throw badRequest('INVALID_INPUT', 'input is not readable'); }
    if (keys.length !== 2 || !keys.includes('sub') || !keys.includes('dependantId')) throw badRequest('INVALID_INPUT', 'input keys must be exactly sub and dependantId');
    if (!hasText(sub, DEPENDANT_SUB_MAX)) throw badRequest('INVALID_INPUT', 'sub is invalid');
    if (typeof dependantId !== 'string' || !SAFE_ID.test(dependantId)) throw badRequest('INVALID_INPUT', 'dependantId is invalid');
    return { sub: sub as string, dependantId };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw badRequest('INVALID_INPUT', 'input is invalid');
  }
}

interface LabelInput { sub: string; ids: string[]; locale: 'en' | 'ar' }
function labelsInput(raw: unknown): LabelInput {
  try {
    if (!isPlain(raw)) throw badRequest('INVALID_INPUT', 'input must be a plain object');
    const o = raw;
    let keys: string[]; let sub: unknown; let idsRaw: unknown; let localeRaw: unknown;
    try { keys = Object.keys(o); sub = o.sub; idsRaw = o.ids; localeRaw = o.locale; } catch { throw badRequest('INVALID_INPUT', 'input is not readable'); }
    if (!keys.every((k) => k === 'sub' || k === 'ids' || k === 'locale')) throw badRequest('INVALID_INPUT', 'input keys must be sub, ids and optional locale');
    if (!hasText(sub, DEPENDANT_SUB_MAX)) throw badRequest('INVALID_INPUT', 'sub is invalid');
    // IR B1: check the array type and bounded length FIRST, then read each element exactly once — never materialise an
    // array-like/Proxy with a large declared length (Array.from before the bounds check could exhaust memory and kill the owner).
    // A throwing getter/Proxy/revoked Proxy is a 400, never a raw error.
    const ids: string[] = [];
    try {
      if (!Array.isArray(idsRaw)) throw badRequest('INVALID_INPUT', `ids must hold 1 to ${DEPENDANT_LABELS_MAX} ids`);
      const len = idsRaw.length;
      if (typeof len !== 'number' || len < 1 || len > DEPENDANT_LABELS_MAX) throw badRequest('INVALID_INPUT', `ids must hold 1 to ${DEPENDANT_LABELS_MAX} ids`);
      for (let i = 0; i < len; i += 1) {
        const id = idsRaw[i];
        if (typeof id !== 'string' || !SAFE_ID.test(id)) throw badRequest('INVALID_INPUT', 'ids holds an invalid id');
        ids.push(id);
      }
    } catch (e) {
      if (e instanceof ApiError) throw e;
      throw badRequest('INVALID_INPUT', 'ids is not readable');
    }
    if (new Set(ids).size !== ids.length) throw badRequest('INVALID_INPUT', 'ids must not repeat');
    let locale: 'en' | 'ar' = 'en';
    if (localeRaw !== undefined) { if (localeRaw !== 'en' && localeRaw !== 'ar') throw badRequest('INVALID_INPUT', 'locale must be en or ar'); locale = localeRaw; }
    return { sub: sub as string, ids, locale };
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw badRequest('INVALID_INPUT', 'input is invalid');
  }
}

/** The one expiry rule (same as `assertGuardian` / `family-hub-core.majorityAt`): ends AT the instant; absent expiry falls back to 18th birthday. */
function majorityMs(row: Record<string, unknown>): number | null {
  const ex = row.expiresAt;
  if (ex instanceof Date && Number.isFinite(ex.getTime())) return ex.getTime();
  if (typeof ex === 'string' || typeof ex === 'number') { const t = new Date(ex).getTime(); if (Number.isFinite(t)) return t; }
  if (ex !== undefined && ex !== null) return null; // present but unusable: fail closed below
  const dob = row.dateOfBirth;
  let d: Date | null = null;
  if (dob instanceof Date) d = dob; else if (typeof dob === 'string' || typeof dob === 'number') d = new Date(dob);
  if (!d || !Number.isFinite(d.getTime())) return null;
  const x = new Date(d.getTime());
  x.setUTCFullYear(x.getUTCFullYear() + 18);
  return x.getTime();
}

function linked(row: Record<string, unknown> | null | undefined, sub: string, dependantId: string): boolean {
  return !!row && row.id === dependantId && row.guardianSub === sub && row.deletedAt === null;
}

function authorityOf(row: Record<string, unknown> | null | undefined, sub: string, dependantId: string, now: Date): DependantAuthorityAnswer {
  if (!linked(row, sub, dependantId)) {
    return { dependantId, authority: 'NOT_GUARDIAN', verified: false, permissions: { ...NONE }, reasonCodes: ['NOT_GUARDIAN'] };
  }
  const r = row as Record<string, unknown>;
  const verified = hasText(r.evidence, 256);
  const m = majorityMs(r);
  if (m === null || m <= now.getTime()) {
    return { dependantId, authority: 'GUARDIAN_EXPIRED', verified, permissions: { ...NONE }, reasonCodes: ['GUARDIAN_ACCESS_EXPIRED'] };
  }
  if (!verified) return { dependantId, authority: 'GUARDIAN_UNVERIFIED', verified: false, permissions: { ...VIEW_ONLY }, reasonCodes: ['EVIDENCE_MISSING'] };
  return { dependantId, authority: 'GUARDIAN_ACTIVE', verified: true, permissions: { ...ALL }, reasonCodes: ['VERIFIED_GUARDIAN'] };
}

/**
 * `patient-identity.dependantAuthority` — derived authority status and reason codes for one guardian/dependant pair (F1 + F6).
 * The owner computes the status from its own row and clock and returns NO raw date or evidence; permissions follow the family-hub rule
 * (verified guardian = VIEW/BOOK/PAY/RESHARE; unverified = VIEW only; expired/not guardian = none).
 */
export async function dependantAuthority(db: DependantAuthorityDelegate, input: unknown, now: Date): Promise<DependantAuthorityAnswer> {
  const { sub, dependantId } = pairInput(input);
  const row = await fromSource(() => db.findFirst({ where: { id: dependantId, guardianSub: sub, deletedAt: null }, select: { ...SAFE_SELECT.authority } }));
  return guardRow(() => authorityOf(row, sub, dependantId, now));
}

function resolvedName(row: Record<string, unknown>, locale: 'en' | 'ar'): string | null {
  const en = hasText(row.nameEn, DEPENDANT_NAME_MAX) ? row.nameEn.trim() : null;
  const ar = hasText(row.nameAr, DEPENDANT_NAME_MAX) ? row.nameAr.trim() : null;
  return locale === 'ar' ? (ar ?? en) : (en ?? ar);
}

function relationshipOf(row: Record<string, unknown>): string | null {
  const r = row.relationship;
  return typeof r === 'string' && (DEPENDANT_RELATIONSHIPS as readonly string[]).includes(r) ? r : null;
}

/**
 * `patient-identity.dependantLabels` — authorised minor-name presentation (F5). Only live links of this guardian (not soft-deleted, not
 * expired by the owner clock) are presented; each item is `{ id, name, relationship }` with one resolved name for the requested locale
 * (fallback en<->ar). Unknown, other-guardian, deleted, expired and nameless rows are simply absent; the answer never carries DOB, expiry
 * or evidence. Input is a closed batch of 1..100 distinct safe ids; duplicates are refused.
 */
export async function dependantLabels(db: DependantLabelsDelegate, input: unknown, now: Date): Promise<DependantLabelsAnswer> {
  const { sub, ids, locale } = labelsInput(input);
  const rows = await fromSource(() => db.findMany({ where: { guardianSub: sub, deletedAt: null, id: { in: ids } }, select: { ...SAFE_SELECT.labels } }));
  return guardRow(() => {
    const byId = new Map<string, Record<string, unknown>>();
    for (const row of rows) {
      if (!row || typeof row !== 'object') continue;
      const r = row as Record<string, unknown>;
      if (typeof r.id !== 'string' || r.guardianSub !== sub || r.deletedAt !== null) continue;
      const m = majorityMs(r);
      if (m === null || m <= now.getTime()) continue; // authority ended: no presentation
      byId.set(r.id, r);
    }
    const items: DependantLabelItem[] = [];
    for (const id of ids) {
      const r = byId.get(id);
      if (!r) continue;
      const name = resolvedName(r, locale);
      if (!name) continue;
      items.push({ id, name, relationship: relationshipOf(r) });
    }
    return { items };
  });
}

/**
 * `patient-identity.dependantBookingIdentity` — the minimum owner-computed booking identity for a guardian's minor (F7 booking site B6).
 * Available only for an ACTIVE verified guardian (evidence present, not expired); the answer carries the resolved full name and gender
 * only — no DOB, expiry, evidence, relationship or guardian value. Every unavailable case (unknown, other guardian, deleted, expired,
 * unverified) gets the same `{ available:false, dependantId, reasonCodes:['AUTHORITY_NOT_ACTIVE'] }`; an active guardian whose row cannot
 * yield a usable name AND a usable non-empty gender (null, absent, blank or non-string gender included) gets `MINIMUM_PROJECTION_UNAVAILABLE`,
 * never a partial projection. Hostile input getters/Proxies and hostile row getters map to the fixed 400 `INVALID_INPUT` / 503
 * `DEPENDANT_OWNER_READ_UNAVAILABLE` codes with no raw message (B2).
 */
export async function dependantBookingIdentity(db: DependantAuthorityDelegate, input: unknown, now: Date): Promise<DependantBookingIdentityAnswer> {
  const { sub, dependantId } = pairInput(input);
  const row = await fromSource(() => db.findFirst({ where: { id: dependantId, guardianSub: sub, deletedAt: null }, select: { ...SAFE_SELECT.booking } }));
  return guardRow(() => {
    const status = authorityOf(row, sub, dependantId, now);
    if (status.authority !== 'GUARDIAN_ACTIVE') return { available: false, dependantId, reasonCodes: ['AUTHORITY_NOT_ACTIVE'] };
    const r = row as Record<string, unknown>;
    const name = resolvedName(r, 'en');
    const g = r.gender;
    // B1: a booking identity without a usable gender is NOT a partial identity: null, absent, blank and non-string all make the projection unavailable
    const gender = typeof g === 'string' && g.trim().length > 0 && g.length <= DEPENDANT_GENDER_MAX ? g.trim() : null;
    if (!name || gender === null) return { available: false, dependantId, reasonCodes: ['MINIMUM_PROJECTION_UNAVAILABLE'] };
    return { available: true, dependantId, fullName: name, gender, reasonCodes: ['VERIFIED_GUARDIAN'] };
  });
}
