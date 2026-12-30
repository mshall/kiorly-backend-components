/**
 * Q-717 owner-side phone and purpose-scoped display-name ops on `patient-identity` (AH-C2 P12-11 N2/N3/ADDR sites). Pure leaf module over minimal
 * structural `patientProfile` delegates: no Prisma client import, no clock or network read at import, no database write. Reuses shared `maskDisplayName`,
 * `sha256Hex` and the existing `RateLimiter` store interface (`common/rate-limit.ts`), never forked.
 *
 * Ops (all `mutating: false, timeoutMs: 3000`):
 * - `displayNameProjection({ sub, purpose, requesterKey? }, caller?)` -> `{ name: string | null }`: strict closed keys and `keyOf`-style `sub` rule
 *   (non-blank, <= 200 chars, exactly as sent), explicit purpose policy map (`DISPLAY_NAME_POLICIES`), live (non-deleted) profile only. Given-name uses
 *   code-point-safe slice (never splits surrogate pairs). Rate-limited, unknown subject, soft-deleted subject, missing name, unauthorized purpose,
 *   invalid `requesterKey` and malformed input ALL return `{ name: null }` (malformed/unauthorized/invalid-requesterKey make zero DB calls).
 * - `resolveSubByPhone({ phone, purpose, requesterKey? }, caller?)` -> `{ sub: string | null }`: strict E.164 `/^\+[1-9]\d{7,14}$/`, `deletedAt: null`
 *   filter, ONE bounded `findMany` with `take: 2`. **Ambiguity fails closed:** `PatientProfile.phone` is NOT unique in schema, so a phone matching 2 or
 *   more live profiles returns `{ sub: null }` (never an arbitrary subject). Invalid phone format, unknown phone, soft-deleted phone, ambiguous phone,
 *   unauthorized purpose, invalid `requesterKey`, rate-limited calls and delegate/limiter failures ALL return deep-equal `{ sub: null }`.
 * - `confirmAddressPhone({ sub, phone, purpose, requesterKey? }, caller?)` -> `{ confirmed: boolean }`: non-mutating phone-match verification ONLY
 *   (address `confirmedAt` write stays in `AddressService.confirm`). **Exact string comparison (no formatting normalisation)** and **deliberate
 *   strictness vs `AddressService.confirm`**: main `confirm` (`if (profile?.phone && profile.phone !== u.phone)`) passes a null stored profile phone for
 *   first-time phone capture; this op NEVER confirms when stored `phone` is null (documented security tightening — consumers migrating from
 *   `AddressService.confirm` must keep first-time null-phone capture on the owner write path or obtain an owner ruling, NOT exact parity claimed).
 *
 * Anti-enumeration and two-tier rate-limit design:
 * - Optional `requesterKey` (opaque ASCII id `/^[A-Za-z0-9_.:-]{1,128}$/`, e.g. verified end-user `sub` or opaque requester reference) scopes rate limits
 *   per requester (hashed with SHA-256 into the bucket label — raw requester key never appears in limiter keys, audit fields or answers). When omitted,
 *   the primary bucket is shared per `(op, purpose, caller)` — that shared-bucket consequence is documented and covered by an explicit test.
 * - Two tiers apply to rate-admitted checks: primary per-requester (or fallback shared) limit PLUS a per-service ceiling limit
 *   (`PHONE_LOOKUP_SERVICE_CEILING`, `ADDRESS_CONFIRM_SERVICE_CEILING`, display ceiling) against `requesterKey` rotation abuse. The ceiling is consumed
 *   ONLY when the primary bucket admits, so one requester over its own limit cannot drain the service ceiling for others; residual: rotating many distinct
 *   `requesterKey` values can still fill and exhaust the ceiling for the window (documented). Limits are fixed-window
 *   over injected `RateLimiter` (default in-memory per factory instance; inject `PgRateLimiter` via `configureIdentityPhoneOps` for cross-instance limits).
 * - Rate keys never contain raw phone or raw requester/subject. Limiter errors fail closed. Rate-limited calls skip the DB lookup (protect owner DB),
 *   perform the fixed dummy digest comparison and return the same non-disclosing answer and coarse audit category as other denials.
 * - Audit emits one event per call with ONLY `{ op, purpose, outcome, rateKeyHash }`: `purpose` allowlisted literal or `'unlisted'`, `outcome` fixed `'OK'`
 *   for EVERY outcome class (logs are neither existence nor rate-limit oracle), `rateKeyHash` SHA-256 hex of internal bucket key. Sink errors never change answers.
 */
import { timingSafeEqual } from 'node:crypto';
import { ApiError } from '../common/errors';
import { maskDisplayName } from '../common/contact-masks';
import { sha256Hex } from '../common/privacy-hash';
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
export const DISPLAY_NAME_RATE = { limit: 60, windowMs: 60_000 } as const;
export const PHONE_LOOKUP_SERVICE_CEILING = { limit: 100, windowMs: 60_000 } as const;
export const ADDRESS_CONFIRM_SERVICE_CEILING = { limit: 150, windowMs: 60_000 } as const;
export const DISPLAY_NAME_SERVICE_CEILING = { limit: 240, windowMs: 60_000 } as const;

export interface DisplayNameProjectionAnswer { name: string | null }
export interface ResolveSubByPhoneAnswer { sub: string | null }
export interface ConfirmAddressPhoneAnswer { confirmed: boolean }

export type IdentityPhoneAuditOp = 'displayNameProjection' | 'resolveSubByPhone' | 'confirmAddressPhone';
export type IdentityPhoneAuditOutcome = 'OK';
export interface IdentityPhoneAuditEvent { op: IdentityPhoneAuditOp; purpose: string; outcome: IdentityPhoneAuditOutcome; rateKeyHash: string }
export type IdentityPhoneAuditSink = (event: IdentityPhoneAuditEvent) => void | Promise<void>;

export interface IdentityPhoneProfileRow { sub?: string | null; phone?: string | null; nameEn?: string | null; nameAr?: string | null; deletedAt?: Date | null }
export interface IdentityPhoneProfileDelegate {
  findUnique(args: { where: { sub: string }; select: Record<string, boolean> }): Promise<IdentityPhoneProfileRow | null>;
  findMany(args: { where: { phone: string; deletedAt: null }; orderBy: { id: 'asc' }; take: number; select: Record<string, boolean> }): Promise<IdentityPhoneProfileRow[]>;
}

export interface IdentityPhoneOwnerOpsOptions {
  limiter?: RateLimiter;
  audit?: IdentityPhoneAuditSink;
  nowMs?: () => number;
  rate?: { phoneLookupLimit?: number; phoneLookupWindowMs?: number; addressConfirmLimit?: number; addressConfirmWindowMs?: number; displayNameLimit?: number; displayNameWindowMs?: number; phoneLookupCeilingLimit?: number; addressConfirmCeilingLimit?: number; displayNameCeilingLimit?: number };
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

function closedFields(x: unknown, expected: readonly string[], optional: readonly string[] = []): Record<string, unknown> | null {
  if (!x || typeof x !== 'object') return null;
  try {
    if (Array.isArray(x)) return null;
    const ks = Object.keys(x as Record<string, unknown>);
    if (ks.length < expected.length || ks.length > expected.length + optional.length) return null;
    if (!expected.every((k) => ks.includes(k))) return null;
    if (!ks.every((k) => expected.includes(k) || optional.includes(k))) return null;
    const out: Record<string, unknown> = {};
    for (const k of [...expected, ...optional]) if (ks.includes(k)) out[k] = (x as Record<string, unknown>)[k]; // each present field read once into local
    return out;
  } catch { return null; }
}

const SAFE_REQUESTER_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
/** Optional per-requester discriminator: label is SHA-256 hex (never raw requester id); invalid shapes set ok=false and fail closed. */
function requesterLabel(v: unknown): { ok: boolean; label: string } {
  if (v === undefined) return { ok: true, label: 'shared-no-requester-key' };
  if (typeof v === 'string' && SAFE_REQUESTER_RE.test(v)) return { ok: true, label: 'rk-' + sha256Hex(v) };
  return { ok: false, label: 'invalid-requester' };
}

function inList(v: unknown, allowed: readonly string[]): string | undefined {
  return typeof v === 'string' && allowed.includes(v) ? v : undefined;
}

function constantTimePhoneEqual(a: string, b: string): boolean {
  // Exact UTF-8 string comparison (NO formatting normalisation): fixed-length 64-hex sha256 digests make timingSafeEqual length-safe and cost constant.
  return timingSafeEqual(Buffer.from(sha256Hex(a), 'utf8'), Buffer.from(sha256Hex(b), 'utf8'));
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
  const displayNameLimit = opts.rate?.displayNameLimit ?? DISPLAY_NAME_RATE.limit;
  const displayNameWindowMs = opts.rate?.displayNameWindowMs ?? DISPLAY_NAME_RATE.windowMs;
  const phoneLookupCeilingLimit = opts.rate?.phoneLookupCeilingLimit ?? PHONE_LOOKUP_SERVICE_CEILING.limit;
  const addressConfirmCeilingLimit = opts.rate?.addressConfirmCeilingLimit ?? ADDRESS_CONFIRM_SERVICE_CEILING.limit;
  const displayNameCeilingLimit = opts.rate?.displayNameCeilingLimit ?? DISPLAY_NAME_SERVICE_CEILING.limit;

  const callerOf = (caller?: string) => (typeof caller === 'string' && caller.trim() && caller.length <= 80 ? caller : 'local');

  async function admit(bucket: string, limit: number, windowMs: number): Promise<boolean> {
    try { return (await limiter.hit(bucket, limit, windowMs)).ok === true; } catch { return false; } // limiter outage fails closed
  }

  async function admitTwoTier(bucket: string, limit: number, windowMs: number, ceilingBucket: string, ceilingLimit: number, ceilingWindowMs: number): Promise<boolean> {
    const primaryOk = await admit(bucket, limit, windowMs);
    if (!primaryOk) return false;
    return admit(ceilingBucket, ceilingLimit, ceilingWindowMs);
  }

  async function emitAudit(op: IdentityPhoneAuditOp, purpose: string, bucketKey: string): Promise<void> {
    try { await auditSink({ op, purpose, outcome: 'OK', rateKeyHash: sha256Hex(bucketKey) }); } catch { /* audit sink failure never changes non-disclosing answer */ }
  }

  return {
    async displayNameProjection(input: unknown, caller?: string): Promise<DisplayNameProjectionAnswer> {
      const f = closedFields(input, ['sub', 'purpose'], ['requesterKey']);
      const sub = keyOf(f?.sub);
      const purpose = inList(f?.purpose, DISPLAY_NAME_PURPOSES) as DisplayNamePurpose | undefined;
      const req = requesterLabel(f?.requesterKey);
      const purposeLabel = purpose ?? 'unlisted';
      const bucketKey = `q717:displayNameProjection:${purposeLabel}:${callerOf(caller)}:r:${req.label}`;
      const ceilingKey = `q717:ceiling:displayNameProjection:${purposeLabel}:${callerOf(caller)}`;
      const rateOk = await admitTwoTier(bucketKey, displayNameLimit, displayNameWindowMs, ceilingKey, displayNameCeilingLimit, displayNameWindowMs);
      if (!sub || !purpose || !req.ok || !rateOk) {
        await emitAudit('displayNameProjection', purposeLabel, bucketKey);
        return { name: null };
      }
      let row: IdentityPhoneProfileRow | null = null;
      try { row = await db.patientProfile.findUnique({ where: { sub }, select: { nameEn: true, nameAr: true, deletedAt: true } }); } catch { row = null; }
      if (!row || row.deletedAt != null) { await emitAudit('displayNameProjection', purposeLabel, bucketKey); return { name: null }; }
      const base = typeof row.nameEn === 'string' && row.nameEn.trim() ? row.nameEn : typeof row.nameAr === 'string' && row.nameAr.trim() ? row.nameAr : null;
      if (!base) { await emitAudit('displayNameProjection', purposeLabel, bucketKey); return { name: null }; }
      const policy = DISPLAY_NAME_POLICIES[purpose];
      const firstToken = base.trim().split(/\s+/)[0] ?? '';
      const name = policy === 'given-name' ? (Array.from(firstToken).slice(0, 80).join('') || null) : maskDisplayName(base);
      await emitAudit('displayNameProjection', purposeLabel, bucketKey);
      return { name };
    },

    async resolveSubByPhone(input: unknown, caller?: string): Promise<ResolveSubByPhoneAnswer> {
      const f = closedFields(input, ['phone', 'purpose'], ['requesterKey']);
      const phone = typeof f?.phone === 'string' ? f.phone : undefined;
      const purpose = inList(f?.purpose, PHONE_LOOKUP_PURPOSES);
      const req = requesterLabel(f?.requesterKey);
      const purposeLabel = purpose ?? 'unlisted';
      const callerLabel = callerOf(caller);
      const bucketKey = `q717:resolveSubByPhone:${purposeLabel}:${callerLabel}:r:${req.label}`;
      const ceilingKey = `q717:ceiling:resolveSubByPhone:${purposeLabel}:${callerLabel}`;
      onStep('input');
      const rateOk = await admitTwoTier(bucketKey, phoneLookupLimit, phoneLookupWindowMs, ceilingKey, phoneLookupCeilingLimit, phoneLookupWindowMs);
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
      let rows: IdentityPhoneProfileRow[] = [];
      try {
        const got = await db.patientProfile.findMany({ where: { phone: lookupPhone, deletedAt: null }, orderBy: { id: 'asc' }, take: 2, select: { sub: true, phone: true } });
        rows = Array.isArray(got) ? got.slice(0, 2) : [];
      } catch { rows = []; }
      onStep('lookup');
      const unique = rows.length === 1 ? rows[0]! : null; // F2: ambiguous shared phone (>=2 live rows) NEVER resolves to an arbitrary subject
      const pairMatches = constantTimePhoneEqual(phoneShapeOk ? phone! : '', unique && typeof unique.phone === 'string' ? unique.phone : '');
      onStep('compare');
      const subOut = purpose !== undefined && phoneShapeOk && req.ok && unique !== null && typeof unique.sub === 'string' && unique.sub.length > 0 && unique.sub.length <= MAX_SUB && pairMatches ? unique.sub : null;
      await emitAudit('resolveSubByPhone', purposeLabel, bucketKey);
      onStep('audit');
      return { sub: subOut };
    },

    async confirmAddressPhone(input: unknown, caller?: string): Promise<ConfirmAddressPhoneAnswer> {
      const f = closedFields(input, ['sub', 'phone', 'purpose'], ['requesterKey']);
      const sub = keyOf(f?.sub);
      const phone = typeof f?.phone === 'string' ? f.phone : undefined;
      const purpose = inList(f?.purpose, ADDRESS_CONFIRM_PURPOSES);
      const req = requesterLabel(f?.requesterKey);
      const purposeLabel = purpose ?? 'unlisted';
      const callerLabel = callerOf(caller);
      const bucketKey = `q717:confirmAddressPhone:${purposeLabel}:${callerLabel}:r:${req.label}`;
      const ceilingKey = `q717:ceiling:confirmAddressPhone:${purposeLabel}:${callerLabel}`;
      onStep('input');
      const rateOk = await admitTwoTier(bucketKey, addressConfirmLimit, addressConfirmWindowMs, ceilingKey, addressConfirmCeilingLimit, addressConfirmWindowMs);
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
      const confirmed = purpose !== undefined && req.ok && sub !== undefined && phoneShapeOk && row !== null && row.deletedAt == null && row.sub === sub && storedPhone !== null && pairMatches;
      await emitAudit('confirmAddressPhone', purposeLabel, bucketKey);
      onStep('audit');
      return { confirmed };
    },

    async resetRateLimits(): Promise<void> {
      try { await limiter.reset(); } catch { /* best-effort test/store reset */ }
    },
  };
}
