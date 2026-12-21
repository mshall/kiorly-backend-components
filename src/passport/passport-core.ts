import { createHmac } from 'node:crypto';
import { ANY_ON_SCAN, canActFor, issuePassportToken, normalizePhone, verifyPassportToken, type HmacKey, type PassportPayload, type PassportPurpose, type Relationship } from '@kiorly/patient-identity';
import { growthKey } from '../common/privacy-hash';

/**
 * Kiorly Digital Health Passport: the pure rules (no I/O). A `kxhp1` token carries only an opaque reference; the demographics a provider may read are decided here from an explicit,
 * patient-approved field list (a grant), never from the request. Medical history is never part of the passport.
 */

export const PASSPORT_PURPOSES = ['IDENTITY_SHARE', 'CHECK_IN'] as const;
export const PASSPORT_PRODUCTS = ['CLINIC', 'PHARMACY', 'LAB', 'RADIOLOGY', 'DENTAL'] as const;
export type PassportProduct = (typeof PASSPORT_PRODUCTS)[number];
/** The only things a grant can ever name. `nationalIdFull` exists so the policy is explicit, but is released only when HEALTH_PASSPORT_ALLOW_FULL_NID=true AND the patient granted it. */
export const PASSPORT_FIELDS = ['name', 'dob', 'sex', 'phone', 'nationalIdLast4', 'nationalIdFull'] as const;
export type PassportField = (typeof PASSPORT_FIELDS)[number];
export const DEFAULT_REQUESTED_FIELDS: PassportField[] = ['name', 'dob', 'sex', 'phone'];
export const PASSPORT_TTL_SECONDS = 120;

export const allowFullNationalId = (): boolean => process.env.HEALTH_PASSPORT_ALLOW_FULL_NID === 'true';

/** Requested fields that this deployment may ever release; `withheld` lists the closed codes of the rest. Unknown names are dropped. */
export function sanitiseFields(requested: readonly string[] | undefined, allowFull = allowFullNationalId()): { allowed: PassportField[]; withheld: PassportField[] } {
  const want = [...new Set((requested?.length ? requested : DEFAULT_REQUESTED_FIELDS) as string[])].filter((f): f is PassportField => (PASSPORT_FIELDS as readonly string[]).includes(f));
  const allowed = want.filter((f) => f !== 'nationalIdFull' || allowFull);
  return { allowed, withheld: want.filter((f) => !allowed.includes(f)) };
}

// ── keyring ──────────────────────────────────────────────────────────────────────────────────────────────────────
const DEV_KEYS: HmacKey[] = [{ kid: 'dev-hp-1', secret: 'kx_dev_health_passport_signing_key_not_for_production' }];

/** Absent in production: returns [] (never throws, never a dev key). HEALTH_PASSPORT_KEYS = JSON array [{"kid":"k2","secret":"<>=16 chars"},{"kid":"k1","secret":"..."}]. The FIRST key signs; all keys verify (rotation: keep the old key until its 120 s tokens are gone). */
export function parseKeyring(raw: string | undefined, isProd: boolean): HmacKey[] {
  if (!raw || !raw.trim()) {
    return isProd ? [] : DEV_KEYS; // production without keys: an EMPTY ring (the platform still boots; passport routes answer 503 HEALTH_PASSPORT_KEYS_NOT_CONFIGURED, see passport-keys.ts)
  }
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { throw new Error('HEALTH_PASSPORT_KEYS is not valid JSON'); }
  if (!Array.isArray(parsed) || parsed.length === 0) throw new Error('HEALTH_PASSPORT_KEYS must be a non-empty JSON array of {kid, secret}');
  const keys = parsed.map((k) => {
    const o = k as { kid?: unknown; secret?: unknown };
    if (typeof o?.kid !== 'string' || !o.kid || typeof o.secret !== 'string' || o.secret.length < 16) throw new Error('HEALTH_PASSPORT_KEYS: every key needs a kid and a secret of at least 16 characters');
    return { kid: o.kid, secret: o.secret } as HmacKey;
  });
  if (new Set(keys.map((k) => k.kid)).size !== keys.length) throw new Error('HEALTH_PASSPORT_KEYS: duplicate kid');
  return keys;
}

// ── token wrappers ───────────────────────────────────────────────────────────────────────────────────────────────
export function signPassport(i: { subjectRef: string; jti: string; providerScope: string; purpose: PassportPurpose; now: Date; ttlSeconds?: number }, keys: HmacKey[]): string {
  return issuePassportToken({ ...i, ttlSeconds: i.ttlSeconds ?? PASSPORT_TTL_SECONDS }, keys[0]!);
}

export type VerifyCode = 'MALFORMED' | 'BAD_SIGNATURE' | 'UNKNOWN_KEY' | 'EXPIRED' | 'NOT_YET_VALID' | 'WRONG_SCOPE' | 'WRONG_PURPOSE';
export function verifyPassport(token: string, keys: HmacKey[], o: { now: Date; providerOrgId: string; expectedPurpose?: PassportPurpose }): { ok: true; payload: PassportPayload } | { ok: false; code: VerifyCode } {
  const r = verifyPassportToken(token, keys, { now: o.now, providerTenantId: o.providerOrgId, expectedPurpose: o.expectedPurpose });
  return r.ok ? r : { ok: false, code: r.code as VerifyCode };
}

/** HTTP mapping of a verification failure (the replay and revocation cases are decided from the database row). */
export const VERIFY_HTTP: Record<string, { status: number; code: string }> = {
  MALFORMED: { status: 401, code: 'PASSPORT_TOKEN_INVALID' }, BAD_SIGNATURE: { status: 401, code: 'PASSPORT_TOKEN_INVALID' }, UNKNOWN_KEY: { status: 401, code: 'PASSPORT_TOKEN_INVALID' }, NOT_YET_VALID: { status: 401, code: 'PASSPORT_TOKEN_INVALID' },
  EXPIRED: { status: 410, code: 'PASSPORT_TOKEN_EXPIRED' }, WRONG_SCOPE: { status: 403, code: 'PASSPORT_WRONG_SCOPE' }, WRONG_PURPOSE: { status: 403, code: 'PASSPORT_WRONG_PURPOSE' },
  REPLAYED: { status: 409, code: 'PASSPORT_TOKEN_REPLAYED' }, REVOKED: { status: 403, code: 'PASSPORT_TOKEN_REVOKED' },
};

export const validScope = (s: string): boolean => s === ANY_ON_SCAN || /^[A-Za-z0-9_-]{3,64}$/.test(s);

// ── guardian authority (canActFor over a Dependant row) ──────────────────────────────────────────────────────────
export interface DependantLike { id: string; guardianSub: string; relationship: string; expiresAt: Date | null; deletedAt: Date | null; createdAt: Date }
const REL: Record<string, Relationship['type']> = { CHILD: 'PARENT', PARENT: 'CAREGIVER', SPOUSE: 'SPOUSE', OTHER: 'REPRESENTATIVE' };

/** The guardian may share the dependant's passport while the Dependant row is live and under the age of majority (expiresAt). Deny by default: a different `actorSub` never passes. */
export function guardianMayShare(dep: DependantLike | null | undefined, actorSub: string, now: Date): { allowed: boolean; code: 'OK' | 'NOT_GUARDIAN' | 'GUARDIAN_ACCESS_EXPIRED' } {
  if (!dep || dep.deletedAt || dep.guardianSub !== actorSub) return { allowed: false, code: 'NOT_GUARDIAN' };
  const rel: Relationship = { type: REL[dep.relationship] ?? 'REPRESENTATIVE', patientId: dep.id, relatedPersonId: actorSub, grants: [{ scope: 'GIVE_CONSENT', ...(dep.expiresAt ? { expiresAt: dep.expiresAt.toISOString() } : {}) }], startsAt: dep.createdAt.toISOString(), ...(dep.expiresAt ? { endsAt: dep.expiresAt.toISOString() } : {}) };
  const r = canActFor(rel, 'GIVE_CONSENT', now);
  return r.allowed ? { allowed: true, code: 'OK' } : { allowed: false, code: 'GUARDIAN_ACCESS_EXPIRED' };
}

// ── per-provider pseudonym ───────────────────────────────────────────────────────────────────────────────────────
/** HMAC(sub[+dependant], provider org and product): one stable value per (person, provider), different for every provider, so two providers cannot correlate the same patient. Key derived from FIELD_ENCRYPTION_KEY (stable across passport key rotation). */
export function kiorlyPatientRef(subjectSub: string, dependantId: string | null | undefined, providerOrgId: string, providerProduct: string): string {
  return 'kxpr_' + createHmac('sha256', growthKey('passport-patient-ref')).update(`${providerProduct}|${providerOrgId}|${subjectSub}|${dependantId ?? ''}`).digest('base64url').slice(0, 32);
}

// ── projection: ONLY granted fields ─────────────────────────────────────────────────────────────────────────────
export interface SubjectSource { nameEn?: string | null; nameAr?: string | null; dateOfBirth?: Date | null; gender?: string | null; phone?: string | null; market?: string | null; nationalId?: string | null }

export function projectFields(src: SubjectSource, granted: readonly string[], requested: readonly string[] | undefined, allowFull = allowFullNationalId()): { fields: Record<string, unknown>; released: PassportField[]; notGranted: PassportField[] } {
  const grantedSet = new Set(granted.filter((f) => f !== 'nationalIdFull' || allowFull));
  const wanted = requested?.length ? sanitiseFields(requested, true).allowed : [...grantedSet] as PassportField[];
  const out: Record<string, unknown> = {}; const released: PassportField[] = []; const notGranted: PassportField[] = [];
  for (const f of wanted) {
    if (!grantedSet.has(f)) { notGranted.push(f); continue; }
    let v: unknown;
    switch (f) {
      case 'name': if (src.nameAr || src.nameEn) v = { ar: src.nameAr ?? null, en: src.nameEn ?? null }; break;
      case 'dob': if (src.dateOfBirth) v = src.dateOfBirth.toISOString().slice(0, 10); break;
      case 'sex': if (src.gender) v = src.gender; break;
      case 'phone': { if (src.phone) { const p = normalizePhone(src.phone, src.market ?? 'EG'); if (p.valid && p.e164) v = p.e164; } break; }
      case 'nationalIdLast4': if (src.nationalId && src.nationalId.length >= 4) v = src.nationalId.slice(-4); break;
      case 'nationalIdFull': if (src.nationalId) v = src.nationalId; break;
    }
    if (v !== undefined) { out[f] = v; released.push(f); } // a field the person does not have is simply absent: nothing is guessed or defaulted
  }
  return { fields: out, released, notGranted };
}
