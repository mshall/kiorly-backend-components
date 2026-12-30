/**
 * Q-717 owner-side phone and purpose-scoped display-name ops on `patient-identity` (AH-C2 P12-11 N2/N3/ADDR sites). Pure leaf module over minimal
 * structural `patientProfile` delegates: no Prisma client import, no clock or network read at import, no database write. Reuses shared `maskDisplayName`
 * and `addressHash` (domain-separated HMAC on the field key) and the existing `RateLimiter` store interface (`common/rate-limit.ts`), never forked.
 *
 * Ops (all `mutating: false, timeoutMs: 3000`):
 * - `displayNameProjection({ sub, purpose })` -> `{ name: string | null }`: strict closed keys and `keyOf`-style `sub` rule (non-blank, <= 200 chars, exactly
 *   as sent), explicit purpose policy map (`DISPLAY_NAME_POLICIES`), live (non-deleted) profile only. Never returns `sub`, phone, email, DOB, gender, national
 *   id or timestamps. Unknown subject, soft-deleted subject, missing name, unauthorized purpose and malformed input ALL return `{ name: null }` without a
 *   distinguishable error (malformed/unauthorized purpose makes zero DB calls).
 * - `resolveSubByPhone({ phone, purpose }, caller?)` -> `{ sub: string | null }`: strict E.164 `/^\+[1-9]\d{7,14}$/` (same shape as `family-hub`/`continuity` phone
 *   lookups), `deletedAt: null` filter (R1/R3/R33 rule). Invalid phone format, unknown phone, soft-deleted phone, unauthorized purpose, rate-limited calls and
 *   delegate/limiter failures ALL return the deep-equal `{ sub: null }` (never a 400 vs 404 distinction, never `Retry-After` in the answer).
 * - `confirmAddressPhone({ sub, phone, purpose }, caller?)` -> `{ confirmed: boolean }`: non-mutating comparison replacing ONLY the phone-match check in
 *   `AddressService.confirm` (`address.service.ts` `PHONE_MISMATCH`; the address `confirmedAt` write stays in `AddressService`). Requires input `sub` to match
 *   the live profile's `sub`, a non-null stored `phone` equal to the supplied E.164 phone, an allowed confirmation purpose and rate budget. Unknown `sub`,
 *   soft-deleted profile, null stored phone, mismatch, malformed input, unauthorized purpose, rate-limited calls and failures ALL return `{ confirmed: false }`.
 *
 * Anti-enumeration / timing design:
 * - Every response field is plain data; malformed input never throws (closed-key validator catches getter/Proxy/revoked-Proxy traps and reads each key once).
 * - On every rate-admitted call, `resolveSubByPhone` and `confirmAddressPhone` execute the SAME fixed step sequence and exactly ONE narrow DB lookup: invalid
 *   keys/shapes substitute fixed dummy lookup keys so the delegate call still runs, and comparison uses `timingSafeEqual` over two fixed-length HMAC digests
 *   (computed on both match and mismatch) before boolean combination, never an early-return string compare. Rate-limited calls skip the DB read (to protect
 *   the owner DB) but perform the dummy digest step and return the same `{ sub: null }` / `{ confirmed: false }` answer with the same coarse audit category.
 * - Rate limits are keyed per `(op, purposeLabel, callerLabel)` bucket using an injected `RateLimiter` (default: in-memory fixed-window counter per factory
 *   instance, single-process scope; inject `PgRateLimiter` via `opts.limiter` or `PatientService.configureIdentityPhoneOps` for cross-instance Postgres limits).
 *   Rate keys never contain raw phone or raw subject. Limiter errors fail closed (deny / `{ sub: null }`), never open the lookup.
 * - Audit emits one event per call with ONLY `{ op, purpose, outcome, rateKeyHash }`: `purpose` is an allowlisted literal or `'unlisted'` (never raw input),
 *   `outcome` is one fixed coarse category `'OK'` for EVERY outcome (match, mismatch, malformed, unauthorized and rate-limited alike, so audit logs are neither
 *   an existence nor a rate-limit oracle), and `rateKeyHash` is a 64-char hex SHA-256 of the internal rate key (never raw phone). Audit sink exceptions never
 *   change the non-disclosing answer.
 */
import { timingSafeEqual } from 'node:crypto';
import { ApiError } from '../common/errors';
import { maskDisplayName } from '../common/contact-masks';
import { addressHash, sha256Hex } from '../common/privacy-hash';
import type { LimitResult, RateLimiter } from '../common/rate-limit';

export const DISPLAY_NAME_PROJECTION_PORT = { port: 'patient-identity', op: 'displayNameProjection', mutating: false, timeoutMs: 3000 } as const;
export const RESOLVE_SUB_BY_PHONE_PORT = { port: 'patient-identity', op: 'resolveSubByPhone', mutating: false, timeoutMs: 3000 } as const;
export const CONFIRM_ADDRESS_PHONE_PORT = { port: 'patient-identity', op: 'confirmAddressPhone', mutating: false, timeoutMs: 3000 } as const;

export const DISPLAY_NAME_PURPOSES = ['clinic-booking', 'care-team', 'directory-public'] as const;
export type DisplayNamePurpose = (typeof DISPLAY_NAME_PURPOSES)[number];
export const DISPLAY_NAME_POLICIES: Readonly<Record<DisplayNamePurpose, 'given-name' | 'masked-name'>> = {
  'clinic-booking': 'given-name',
  'care-team': 'masked-name',
  'directory-public': 'masked-name',
};

export const PHONE_LOOKUP_PURPOSES = ['whatsapp-booking', 'record-share', 'family-hub-invite'] as const;
export const ADDRESS_CONFIRM_PURPOSES = ['address-confirmation'] as const;

export const PHONE_LOOKUP_RATE = { limit: 20, windowMs: 60_000 } as const;
export const ADDRESS_CONFIRM_RATE = { limit: 30, windowMs: 60_000 } as const;

export interface DisplayNameProjectionAnswer { name: string | null }
export interface ResolveSubByPhoneAnswer { sub: string | null }
export interface ConfirmAddressPhoneAnswer { confirmed: boolean }

export type IdentityPhoneAuditOp = 'resolveSubByPhone' | 'confirmAddressPhone';
export type IdentityPhoneAuditOutcome = 'OK';
export interface IdentityPhoneAuditEvent { op: IdentityPhoneAuditOp; purpose: string; outcome: IdentityPhoneAuditOutcome; rateKeyHash: string }
export type IdentityPhoneAuditSink = (event: IdentityPhoneAuditEvent) => void | Promise<void>;

export interface IdentityPhoneProfileRow { sub?: string | null; phone?: string | null; nameEn?: string | null; nameAr?: string | null; deletedAt?: Date | null }
export interface IdentityPhoneProfileDelegate {
  findUnique(args: { where: { sub: string }; select: Record<string, boolean> }): Promise<IdentityPhoneProfileRow | null>;
  findFirst(args: { where: { phone: string; deletedAt: null }; select: Record<string, boolean> }): Promise<IdentityPhoneProfileRow | null>;
}

export interface IdentityPhoneOwnerOpsOptions {
  limiter?: RateLimiter;
  audit?: IdentityPhoneAuditSink;
  nowMs?: () => number;
  rate?: { phoneLookupLimit?: number; phoneLookupWindowMs?: number; addressConfirmLimit?: number; addressConfirmWindowMs?: number };
  onStep?: (step: string) => void;
}

const E164_RE = /^\+[1-9]\d{7,14}$/;
const MAX_SUB = 200;
const DUMMY_PHONE = '+19990000000'; // fixed synthetic sentinel lookup for invalid phone shapes; result never authorizes
const DUMMY_SUB = 'q717-invalid-sub-sentinel';
const PHONE_OP_ANSWER_CODE = 'PHONE_OP_ANSWER_MALFORMED';
const PHONE_OP_ANSWER_MESSAGE = 'Owner response is not valid';

/** Strict E.164 check `/^\+[1-9]\d{7,14}$/` (8-15 digits, no trim/coercion, length cap built in). */
export function isValidE164Phone(v: unknown): v is string {
  return typeof v === 'string' && E164_RE.test(v);
}

function keyOf(v: unknown): string | undefined {
  return typeof v === 'string' && v.trim() !== '' && v.length <= MAX_SUB ? v : undefined;
}

function closedFields(x: unknown, expected: readonly string[]): Record<string, unknown> | null {
  if (!x || typeof x !== 'object') return null;
  try {
    if (Array.isArray(x)) return null;
    const ks = Object.keys(x as Record<string, unknown>);
    if (ks.length !== expected.length || !expected.every((k) => ks.includes(k))) return null;
    const out: Record<string, unknown> = {};
    for (const k of expected) out[k] = (x as Record<string, unknown>)[k]; // each field read once into local
    return out;
  } catch { return null; }
}

function inList(v: unknown, allowed: readonly string[]): string | undefined {
  return typeof v === 'string' && allowed.includes(v) ? v : undefined;
}

function constantTimePhoneEqual(a: string, b: string): boolean {
  // Both HMACs are fixed-length base64url digests (43 chars), so timingSafeEqual never throws on length and compare cost is fixed.
  return timingSafeEqual(Buffer.from(addressHash(a)), Buffer.from(addressHash(b)));
}

function memoryFixedWindowLimiter(nowMs: () => number): RateLimiter {
  const map = new Map<string, { windowStart: number; count: number }>();
  const entryFor = (key: string, windowMs: number) => {
    const start = Math.floor(nowMs() / windowMs) * windowMs;
    let e = map.get(key);
    if (!e || e.windowStart !== start) { e = { windowStart: start, count: 0 }; map.set(key, e); }
    if (map.size > 10_000) { for (const [k, v] of map) if (v.windowStart !== start) map.delete(k); }
    return e;
  };
  return {
    hit(key: string, limit: number, windowMs: number): LimitResult {
      const e = entryFor(key, windowMs);
      if (e.count >= limit) return { ok: false, retryAfterSec: Math.max(1, Math.ceil((e.windowStart + windowMs - nowMs()) / 1000)) };
      e.count += 1;
      return { ok: true, retryAfterSec: 0 };
    },
    blocked(key: string, limit: number, windowMs: number): LimitResult {
      const e = entryFor(key, windowMs);
      const over = e.count >= limit;
      return { ok: !over, retryAfterSec: over ? Math.max(1, Math.ceil((e.windowStart + windowMs - nowMs()) / 1000)) : 0 };
    },
    reset(): void { map.clear(); },
  };
}

export function parseDisplayNameProjectionAnswer(x: unknown): DisplayNameProjectionAnswer {
  const bad = () => new ApiError(502, PHONE_OP_ANSWER_CODE, PHONE_OP_ANSWER_MESSAGE);
  if (!x || typeof x !== 'object') throw bad();
  const o = x as Record<string, unknown>;
  let keys: string[]; let name: unknown; let isArr: boolean;
  try { keys = Object.keys(o); isArr = Array.isArray(o); name = o.name; } catch { throw bad(); }
  if (isArr || keys.length !== 1 || !keys.includes('name')) throw bad();
  if (!(name === null || (typeof name === 'string' && name.length > 0 && name.length <= 160))) throw bad();
  return { name: name as string | null };
}

export function parseResolveSubByPhoneAnswer(x: unknown): ResolveSubByPhoneAnswer {
  const bad = () => new ApiError(502, PHONE_OP_ANSWER_CODE, PHONE_OP_ANSWER_MESSAGE);
  if (!x || typeof x !== 'object') throw bad();
  const o = x as Record<string, unknown>;
  let keys: string[]; let sub: unknown; let isArr: boolean;
  try { keys = Object.keys(o); isArr = Array.isArray(o); sub = o.sub; } catch { throw bad(); }
  if (isArr || keys.length !== 1 || !keys.includes('sub')) throw bad();
  if (!(sub === null || (typeof sub === 'string' && sub.length > 0 && sub.length <= MAX_SUB))) throw bad();
  return { sub: sub as string | null };
}

export function parseConfirmAddressPhoneAnswer(x: unknown): ConfirmAddressPhoneAnswer {
  const bad = () => new ApiError(502, PHONE_OP_ANSWER_CODE, PHONE_OP_ANSWER_MESSAGE);
  if (!x || typeof x !== 'object') throw bad();
  const o = x as Record<string, unknown>;
  let keys: string[]; let confirmed: unknown; let isArr: boolean;
  try { keys = Object.keys(o); isArr = Array.isArray(o); confirmed = o.confirmed; } catch { throw bad(); }
  if (isArr || keys.length !== 1 || !keys.includes('confirmed') || typeof confirmed !== 'boolean') throw bad();
  return { confirmed };
}

/**
 * Factory for the three owner operations over `db.patientProfile`. Default `limiter` is an in-memory fixed-window limiter scoped to one factory/service
 * instance (documented single-process boundary; inject `PgRateLimiter` for cross-instance Postgres limiting). `audit` defaults to no-op. `nowMs` and
 * `onStep` exist for deterministic clock and work-step testing; `onStep` never affects returned data.
 */
export function createIdentityPhoneOwnerOps(db: { patientProfile: IdentityPhoneProfileDelegate }, opts: IdentityPhoneOwnerOpsOptions = {}) {
  const nowMs = opts.nowMs ?? (() => Date.now());
  const limiter = opts.limiter ?? memoryFixedWindowLimiter(nowMs);
  const auditSink: IdentityPhoneAuditSink = opts.audit ?? (() => undefined);
  const onStep = (s: string) => { opts.onStep?.(s); };

  const phoneLookupLimit = opts.rate?.phoneLookupLimit ?? PHONE_LOOKUP_RATE.limit;
  const phoneLookupWindowMs = opts.rate?.phoneLookupWindowMs ?? PHONE_LOOKUP_RATE.windowMs;
  const addressConfirmLimit = opts.rate?.addressConfirmLimit ?? ADDRESS_CONFIRM_RATE.limit;
  const addressConfirmWindowMs = opts.rate?.addressConfirmWindowMs ?? ADDRESS_CONFIRM_RATE.windowMs;

  async function admit(bucket: string, limit: number, windowMs: number): Promise<boolean> {
    try { return (await limiter.hit(bucket, limit, windowMs)).ok === true; } catch { return false; } // limiter outage fails closed
  }

  async function emitAudit(op: IdentityPhoneAuditOp, purpose: string, bucketKey: string): Promise<void> {
    try { await auditSink({ op, purpose, outcome: 'OK', rateKeyHash: sha256Hex(bucketKey) }); } catch { /* audit sink failure never changes non-disclosing answer */ }
  }

  return {
    async displayNameProjection(input: unknown): Promise<DisplayNameProjectionAnswer> {
      const f = closedFields(input, ['sub', 'purpose']);
      const sub = keyOf(f?.sub);
      const purpose = inList(f?.purpose, DISPLAY_NAME_PURPOSES) as DisplayNamePurpose | undefined;
      if (!sub || !purpose) return { name: null };
      let row: IdentityPhoneProfileRow | null = null;
      try { row = await db.patientProfile.findUnique({ where: { sub }, select: { nameEn: true, nameAr: true, deletedAt: true } }); } catch { row = null; }
      if (!row || row.deletedAt != null) return { name: null };
      const base = typeof row.nameEn === 'string' && row.nameEn.trim() ? row.nameEn : typeof row.nameAr === 'string' && row.nameAr.trim() ? row.nameAr : null;
      if (!base) return { name: null };
      const policy = DISPLAY_NAME_POLICIES[purpose];
      const name = policy === 'given-name' ? (base.trim().split(/\s+/)[0] ?? '').slice(0, 80) || null : maskDisplayName(base);
      return { name };
    },

    async resolveSubByPhone(input: unknown, caller?: string): Promise<ResolveSubByPhoneAnswer> {
      const f = closedFields(input, ['phone', 'purpose']);
      const phone = typeof f?.phone === 'string' ? f.phone : undefined;
      const purpose = inList(f?.purpose, PHONE_LOOKUP_PURPOSES);
      const purposeLabel = purpose ?? 'unlisted';
      const callerLabel = typeof caller === 'string' && caller.trim() && caller.length <= 80 ? caller : 'local';
      const bucketKey = `q717:resolveSubByPhone:${purposeLabel}:${callerLabel}`;
      onStep('input');
      const rateOk = await admit(bucketKey, phoneLookupLimit, phoneLookupWindowMs);
      onStep('rate');
      const phoneShapeOk = phone !== undefined && isValidE164Phone(phone);
      if (!rateOk) {
        constantTimePhoneEqual(phoneShapeOk ? phone! : '', DUMMY_PHONE); // bounded dummy digest work, no DB hit while rate-limited
        onStep('compare');
        await emitAudit('resolveSubByPhone', purposeLabel, bucketKey);
        onStep('audit');
        return { sub: null };
      }
      const lookupPhone = phoneShapeOk ? phone! : DUMMY_PHONE;
      let row: IdentityPhoneProfileRow | null = null;
      try { row = await db.patientProfile.findFirst({ where: { phone: lookupPhone, deletedAt: null }, select: { sub: true, phone: true } }); } catch { row = null; }
      onStep('lookup');
      const pairMatches = constantTimePhoneEqual(phoneShapeOk ? phone! : '', typeof row?.phone === 'string' ? row.phone : '');
      onStep('compare');
      const subOut = purpose !== undefined && phoneShapeOk && !!row && typeof row.sub === 'string' && row.sub.length > 0 && row.sub.length <= MAX_SUB && pairMatches ? row.sub : null;
      await emitAudit('resolveSubByPhone', purposeLabel, bucketKey);
      onStep('audit');
      return { sub: subOut };
    },

    async confirmAddressPhone(input: unknown, caller?: string): Promise<ConfirmAddressPhoneAnswer> {
      const f = closedFields(input, ['sub', 'phone', 'purpose']);
      const sub = keyOf(f?.sub);
      const phone = typeof f?.phone === 'string' ? f.phone : undefined;
      const purpose = inList(f?.purpose, ADDRESS_CONFIRM_PURPOSES);
      const purposeLabel = purpose ?? 'unlisted';
      const callerLabel = typeof caller === 'string' && caller.trim() && caller.length <= 80 ? caller : 'local';
      const bucketKey = `q717:confirmAddressPhone:${purposeLabel}:${callerLabel}`;
      onStep('input');
      const rateOk = await admit(bucketKey, addressConfirmLimit, addressConfirmWindowMs);
      onStep('rate');
      const phoneShapeOk = phone !== undefined && isValidE164Phone(phone);
      if (!rateOk) {
        constantTimePhoneEqual(phoneShapeOk ? phone! : '', DUMMY_PHONE);
        onStep('compare');
        await emitAudit('confirmAddressPhone', purposeLabel, bucketKey);
        onStep('audit');
        return { confirmed: false };
      }
      const lookupSub = sub ?? DUMMY_SUB;
      let row: IdentityPhoneProfileRow | null = null;
      try { row = await db.patientProfile.findUnique({ where: { sub: lookupSub }, select: { sub: true, phone: true, deletedAt: true } }); } catch { row = null; }
      onStep('lookup');
      const storedPhone = row && row.deletedAt == null && row.sub === sub && typeof row.phone === 'string' && row.phone.length > 0 ? row.phone : null;
      const pairMatches = constantTimePhoneEqual(phoneShapeOk ? phone! : '', storedPhone ?? '');
      onStep('compare');
      const confirmed = purpose !== undefined && sub !== undefined && phoneShapeOk && row !== null && row.deletedAt == null && row.sub === sub && storedPhone !== null && pairMatches;
      await emitAudit('confirmAddressPhone', purposeLabel, bucketKey);
      onStep('audit');
      return { confirmed };
    },

    async resetRateLimits(): Promise<void> {
      try { await limiter.reset(); } catch { /* best-effort test/store reset */ }
    },
  };
}
