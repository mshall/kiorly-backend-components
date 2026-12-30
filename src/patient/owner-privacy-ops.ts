/**
 * Q-716 owner privacy rules (F2 booking identity and F3 owner-generated DSAR export with requester verification and time-limited audited delivery).
 * Pure functions over minimal structural delegates: no Prisma client import, no Nest module, no clock or network read at import, no decryption import.
 *
 * F2 (`bookingIdentityOwner`): minimum booking attributes + opaque HMAC refs (`subRefOf` by default). Never returns raw `sub`, internal row `id`,
 * dependantId, email, DOB or any `nationalId` value and never selects `nationalIdEnc`. Keeps owner refusal codes: `PROFILE_NOT_FOUND` (also used for
 * market mismatch so wrong market is indistinguishable from unknown subject), `NOT_GUARDIAN`, `GUARDIAN_ACCESS_EXPIRED` (`assertGuardian` rule
 * `expiresAt <= now` ends authority), `PROFILE_INCOMPLETE`. Dependant contact phone is the guardian's phone (`contactIsGuardian: true`).
 *
 * F3 (`dsarExportGenerateOwner` / `dsarExportStatusOwner` and owner-internal `deliverOwnerDsarExport`): requester identity verified on owner via an
 * injected session lookup (`AuthSession.sid` with matching `sub` and `revokedAt === null`). Export built inside owner through injected `buildExport`
 * (reuses `PatientService.buildExport` sections at wiring) and scrubbed of raw national-id and credential/IP-hash keys recursively before persistence.
 * Port answers NEVER carry the export payload or profile rows: they carry only opaque delivery metadata (`requestId`, `status`, `expiresAt`,
 * HMAC `deliveryRef` and `legalCompletenessStatus: 'PENDING_PROFESSIONAL_VALIDATION'`). Legal completeness review stays pending; full export payload
 * is returned ONLY by the owner-internal audited delivery helper (never registered as a port op), and only after re-verifying session, ticket HMAC,
 * `sub` match and expiry and recording a mandatory success audit row (audit failure fails closed without returning payload or ticket).
 */
import { createHmac, timingSafeEqual } from 'node:crypto';
import { ApiError, badRequest, forbidden, notFound } from '../common/errors';
import { sha256Hex, subRefOf } from '../common/privacy-hash';

export const OWNER_DSAR_TICKET_TTL_MS = 30 * 60_000;
export const DSAR_LEGAL_COMPLETENESS_STATUS = 'PENDING_PROFESSIONAL_VALIDATION';

const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const SAFE_ID_RE = /^[A-Za-z0-9_.:-]{1,128}$/;
const CALL_ID_RE = /^[A-Za-z0-9_.:-]{1,80}$/;
const MARKET_RE = /^[A-Z]{2}$/;
const BANNED_EXPORT_KEYS = new Set(['nationalid', 'nationalidfull', 'nationalidenc', 'nationalidhash', 'nationalidlast4', 'secrethash', 'passwordhash', 'tokenhash', 'iphash']);

const isObj = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const p = Object.getPrototypeOf(v);
  return p === Object.prototype || p === null;
};

/** Reads exact allowed keys ONCE inside try/catch: hostile getters/Proxies/revoked Proxies return null (never raw throw). */
export function readClosedFields(x: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | null {
  try {
    if (!isObj(x)) return null;
    const ks = Object.keys(x);
    if (ks.length < required.length || ks.length > required.length + optional.length) return null;
    if (!required.every((k) => ks.includes(k))) return null;
    if (!ks.every((k) => required.includes(k) || optional.includes(k))) return null;
    const out: Record<string, unknown> = {};
    for (const k of [...required, ...optional]) if (ks.includes(k)) out[k] = x[k];
    return out;
  } catch { return null; }
}

/** Fixed-code error mapper: keeps status and safe uppercase code of domain ApiError but replaces message with fixed text (no cause/message echo). */
export function toSafeApiError(e: unknown, fallbackStatus: number, fallbackCode: string, fixedMessage: string): ApiError {
  try {
    if (e instanceof ApiError) {
      const st = e.getStatus();
      const code = typeof e.code === 'string' && SAFE_CODE_RE.test(e.code) ? e.code : fallbackCode;
      if (Number.isInteger(st) && st >= 400 && st < 600) return new ApiError(st, code, fixedMessage);
    }
  } catch { /* fall through to fixed fallback */ }
  return new ApiError(fallbackStatus, fallbackCode, fixedMessage);
}

function nonBlank(v: unknown, max: number): string | undefined {
  return typeof v === 'string' && v.trim().length > 0 && v.length <= max ? v : undefined;
}

// ---------------------------------------------------------------- F2 booking identity

export interface OwnerBookingProfileDelegate {
  findUnique(args: { where: { sub: string }; select: Record<string, boolean> }): Promise<Record<string, unknown> | null>;
}
export interface OwnerBookingDependantDelegate {
  findFirst(args: { where: Record<string, unknown>; select: Record<string, boolean> }): Promise<Record<string, unknown> | null>;
}
export interface OwnerBookingIdentityAnswer {
  subjectRef: string;
  patientRef: string;
  phone: string;
  firstNameEn: string;
  lastNameEn: string;
  gender: string | null;
  locale: string | null;
  subjectKind: 'SELF' | 'DEPENDANT';
  contactIsGuardian: boolean;
}

export async function runOwnerBookingIdentity(
  deps: { profile: OwnerBookingProfileDelegate; dependant: OwnerBookingDependantDelegate },
  input: unknown,
  opts: { nowMs?: number; makeRef?: (s: string) => string } = {},
): Promise<OwnerBookingIdentityAnswer> {
  const f = readClosedFields(input, ['sub', 'market'], ['dependantId']);
  const sub = f ? nonBlank(f.sub, 200) : undefined;
  const market = f && typeof f.market === 'string' && MARKET_RE.test(f.market) ? f.market : undefined;
  const hasDep = !!f && Object.prototype.hasOwnProperty.call(f, 'dependantId') && f.dependantId !== undefined;
  const depId = hasDep ? (typeof f!.dependantId === 'string' && SAFE_ID_RE.test(f!.dependantId) ? f!.dependantId as string : undefined) : undefined;
  if (!sub || !market || (hasDep && !depId)) throw badRequest('INVALID_INPUT', 'Booking identity input is invalid');

  const nowMs = opts.nowMs ?? Date.now();
  const refOf = opts.makeRef ?? ((s: string) => subRefOf(s));

  let p: Record<string, unknown> | null = null;
  try {
    p = await deps.profile.findUnique({
      where: { sub },
      select: { sub: true, market: true, phone: true, nameEn: true, gender: true, preferredLocale: true, deletedAt: true },
    });
  } catch (e) {
    throw toSafeApiError(e, 503, 'BOOKING_IDENTITY_READ_UNAVAILABLE', 'Owner profile read is unavailable');
  }
  if (!p || (p.deletedAt !== null && p.deletedAt !== undefined) || p.market !== market) {
    throw notFound('PROFILE_NOT_FOUND', 'Owner profile unavailable for booking');
  }

  const locale = typeof p.preferredLocale === 'string' ? p.preferredLocale : null;
  if (depId !== undefined) {
    let d: Record<string, unknown> | null = null;
    try {
      d = await deps.dependant.findFirst({
        where: { id: depId, guardianSub: sub, deletedAt: null },
        select: { id: true, guardianSub: true, deletedAt: true, expiresAt: true, nameEn: true, gender: true },
      });
    } catch (e) {
      throw toSafeApiError(e, 503, 'BOOKING_IDENTITY_READ_UNAVAILABLE', 'Owner dependant read is unavailable');
    }
    if (!d || d.deletedAt != null) throw forbidden('NOT_GUARDIAN', 'Not a guardian of this dependant');
    const ex = d.expiresAt;
    if (ex !== null && ex !== undefined) {
      const exMs = ex instanceof Date ? ex.getTime() : new Date(typeof ex === 'string' || typeof ex === 'number' ? ex : NaN).getTime();
      if (!Number.isFinite(exMs) || exMs <= nowMs) throw forbidden('GUARDIAN_ACCESS_EXPIRED', 'Guardian authority has ended');
    }
    const dn = typeof d.nameEn === 'string' ? d.nameEn.trim() : '';
    const dp = dn ? dn.split(/\s+/) : [];
    if (!dp[0]) throw badRequest('PROFILE_INCOMPLETE', 'Dependant name is required to book');
    const phone = typeof p.phone === 'string' ? p.phone : '';
    return {
      subjectRef: refOf('booking-guardian:' + sub),
      patientRef: refOf('booking-dependant:' + sub + ':' + depId),
      phone,
      firstNameEn: dp[0],
      lastNameEn: dp.slice(1).join(' ') || dp[0]!,
      gender: typeof d.gender === 'string' ? d.gender : null,
      locale,
      subjectKind: 'DEPENDANT',
      contactIsGuardian: true,
    };
  }

  const pn = typeof p.nameEn === 'string' ? p.nameEn.trim() : '';
  const parts = pn ? pn.split(/\s+/) : [];
  if (typeof p.phone !== 'string' || !p.phone || !parts[0]) throw badRequest('PROFILE_INCOMPLETE', 'Name and phone are required to book');
  return {
    subjectRef: refOf('booking-guardian:' + sub),
    patientRef: refOf('booking-self:' + sub),
    phone: p.phone,
    firstNameEn: parts[0],
    lastNameEn: parts.slice(1).join(' ') || parts[0],
    gender: typeof p.gender === 'string' ? p.gender : null,
    locale,
    subjectKind: 'SELF',
    contactIsGuardian: false,
  };
}

// ---------------------------------------------------------------- F3 DSAR export

export interface DataRequestRowLike {
  id: string;
  sub: string;
  kind: string;
  status: string;
  result?: unknown;
  requestedAt?: Date | string;
  completedAt?: Date | string | null;
}

export interface OwnerDsarDeps {
  findSession(sid: string): Promise<{ sub?: unknown; revokedAt?: Date | string | null } | null>;
  upsertExport(args: { id: string; sub: string; result: Record<string, unknown>; now: Date }): Promise<{ id: string; requestedAt?: Date | string; result?: unknown }>;
  findExport(id: string): Promise<DataRequestRowLike | null>;
  audit(ev: { actorSub: string; action: string; code: string; resourceId?: string }): Promise<void>;
  buildExport(sub: string): Promise<Record<string, unknown>>;
}

export interface DsarDeliveryMeta {
  requestId: string;
  status: 'COMPLETED';
  expiresAt: string;
  deliveryRef: string;
  legalCompletenessStatus: string;
}

export interface DsarStatusAnswer {
  requestId: string;
  status: string | null;
  expiresAt: string | null;
  expired: boolean;
  validTicket: boolean;
}

function scrubValue(v: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (v === null || v === undefined || typeof v === 'string' || typeof v === 'boolean') return v ?? null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (v instanceof Date) return Number.isFinite(v.getTime()) ? v.toISOString() : null;
  if (depth > 15 || typeof v !== 'object') return null;
  if (seen.has(v as object)) return null;
  seen.add(v as object);
  if (Array.isArray(v)) return v.map((item) => scrubValue(item, depth + 1, seen));
  const out: Record<string, unknown> = {};
  for (const k of Object.keys(v as Record<string, unknown>)) {
    const kl = k.toLowerCase();
    if (BANNED_EXPORT_KEYS.has(kl) || k === '__proto__' || k === 'constructor' || k === 'prototype') continue;
    try { out[k] = scrubValue((v as Record<string, unknown>)[k], depth + 1, seen); } catch { out[k] = null; }
  }
  return out;
}

/** Recursive national-id / hash scrub for export sections (fresh plain objects, safe on Dates). */
export function scrubOwnerDsarExport(raw: unknown): Record<string, unknown> {
  const out = scrubValue(raw, 0, new WeakSet<object>());
  return isObj(out) ? out : {};
}

function ticketSig(requestId: string, sub: string, expMs: number, key: Buffer | string): string {
  return createHmac('sha256', key).update(`dsar-delivery-v1\n${requestId}\n${sha256Hex(sub)}\n${expMs}`).digest('base64url');
}

function mintDeliveryTicket(requestId: string, sub: string, expMs: number, key: Buffer | string): string {
  return `${expMs}.${ticketSig(requestId, sub, expMs, key)}`;
}

function parseAndVerifyTicket(deliveryRef: unknown, requestId: string, sub: string, key: Buffer | string): { okSig: boolean; expMs: number | null } {
  if (typeof deliveryRef !== 'string' || deliveryRef.length > 100) return { okSig: false, expMs: null };
  const dot = deliveryRef.indexOf('.');
  if (dot < 1) return { okSig: false, expMs: null };
  const expPart = deliveryRef.slice(0, dot);
  const sig = deliveryRef.slice(dot + 1);
  if (!/^\d{13}$/.test(expPart) || !/^[A-Za-z0-9_-]{43}$/.test(sig)) return { okSig: false, expMs: null };
  const expMs = Number(expPart);
  if (!Number.isSafeInteger(expMs)) return { okSig: false, expMs: null };
  const expected = ticketSig(requestId, sub, expMs, key);
  const a = Buffer.from(sig, 'utf8'); const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) return { okSig: false, expMs };
  return { okSig: true, expMs };
}

async function verifySession(deps: OwnerDsarDeps, sessionSid: string, sub: string): Promise<'OK' | 'DENIED' | 'UNAVAILABLE'> {
  try {
    const s = await deps.findSession(sessionSid);
    if (!s) return 'DENIED';
    if (typeof s.sub !== 'string' || s.sub !== sub) return 'DENIED';
    if (s.revokedAt !== null && s.revokedAt !== undefined) return 'DENIED';
    return 'OK';
  } catch { return 'UNAVAILABLE'; }
}

async function auditBestEffort(deps: OwnerDsarDeps, ev: { actorSub: string; action: string; code: string; resourceId?: string }): Promise<void> {
  try { await deps.audit(ev); } catch { /* refusal audit best-effort; refusal still thrown */ }
}

async function auditRequired(deps: OwnerDsarDeps, ev: { actorSub: string; action: string; code: string; resourceId?: string }): Promise<void> {
  try { await deps.audit(ev); } catch { throw new ApiError(503, 'DSAR_AUDIT_UNAVAILABLE', 'Export audit could not be recorded'); }
}

function parseTicketRefArgs(input: unknown): { sub: string; sessionSid: string; requestId: string; deliveryRef: string } | null {
  const f = readClosedFields(input, ['sub', 'sessionSid', 'requestId', 'deliveryRef']);
  if (!f) return null;
  const sub = nonBlank(f.sub, 200); const sessionSid = nonBlank(f.sessionSid, 200);
  const requestId = typeof f.requestId === 'string' && f.requestId.length >= 1 && f.requestId.length <= 80 ? f.requestId : undefined;
  const deliveryRef = typeof f.deliveryRef === 'string' && f.deliveryRef.length >= 1 && f.deliveryRef.length <= 120 ? f.deliveryRef : undefined;
  if (!sub || !sessionSid || !requestId || !deliveryRef) return null;
  return { sub, sessionSid, requestId, deliveryRef };
}

/** F3 generate: verifies requester session on owner, builds+scrubs export in owner, stores in DataRequest, returns opaque metadata only. */
export async function requestOwnerDsarExport(
  deps: OwnerDsarDeps,
  input: unknown,
  opts: { nowMs: number; ticketKey: Buffer | string; ttlMs?: number },
): Promise<DsarDeliveryMeta> {
  const f = readClosedFields(input, ['sub', 'sessionSid', 'callId']);
  const sub = f ? nonBlank(f.sub, 200) : undefined;
  const sessionSid = f ? nonBlank(f.sessionSid, 200) : undefined;
  const callId = f && typeof f.callId === 'string' && CALL_ID_RE.test(f.callId) ? f.callId : undefined;
  if (!sub || !sessionSid || !callId) throw badRequest('INVALID_INPUT', 'DSAR export request input is invalid');

  const id = 'dsar_' + sha256Hex(sub + ':' + callId).slice(0, 40);
  const ttlMs = Math.min(opts.ttlMs ?? OWNER_DSAR_TICKET_TTL_MS, OWNER_DSAR_TICKET_TTL_MS);

  const sr = await verifySession(deps, sessionSid, sub);
  if (sr === 'UNAVAILABLE') {
    await auditBestEffort(deps, { actorSub: sub, action: 'dsar.export_refused', code: 'DSAR_REQUESTER_CHECK_UNAVAILABLE', resourceId: id });
    throw new ApiError(503, 'DSAR_REQUESTER_CHECK_UNAVAILABLE', 'Requester session check is unavailable');
  }
  if (sr !== 'OK') {
    await auditBestEffort(deps, { actorSub: sub, action: 'dsar.export_refused', code: 'DSAR_REQUESTER_UNAUTHORIZED', resourceId: id });
    throw new ApiError(403, 'DSAR_REQUESTER_UNAUTHORIZED', 'Requester could not be verified for export');
  }

  let raw: Record<string, unknown>;
  try { raw = await deps.buildExport(sub); } catch {
    await auditBestEffort(deps, { actorSub: sub, action: 'dsar.export_refused', code: 'DSAR_EXPORT_BUILD_UNAVAILABLE', resourceId: id });
    throw new ApiError(503, 'DSAR_EXPORT_BUILD_UNAVAILABLE', 'Owner export generation is unavailable');
  }
  const expCandidate = opts.nowMs + ttlMs;
  const bodyToStore: Record<string, unknown> = {
    ...scrubOwnerDsarExport(raw),
    generatedAt: new Date(opts.nowMs).toISOString(),
    legalCompletenessStatus: DSAR_LEGAL_COMPLETENESS_STATUS,
    deliveryExpiresAt: new Date(expCandidate).toISOString(),
  };

  let stored: { id: string; result?: unknown };
  try { stored = await deps.upsertExport({ id, sub, result: bodyToStore, now: new Date(opts.nowMs) }); } catch {
    throw new ApiError(503, 'DSAR_EXPORT_STORE_UNAVAILABLE', 'Owner export persistence is unavailable');
  }
  const srObj = isObj(stored.result) ? stored.result : bodyToStore;
  const storedExp = typeof srObj.deliveryExpiresAt === 'string' ? Date.parse(srObj.deliveryExpiresAt) : NaN;
  const expMs = Number.isFinite(storedExp) ? storedExp : expCandidate;
  const deliveryRef = mintDeliveryTicket(id, sub, expMs, opts.ticketKey);

  await auditRequired(deps, { actorSub: sub, action: 'dsar.export_generated', code: 'EXPORT_READY', resourceId: id });
  return { requestId: id, status: 'COMPLETED', expiresAt: new Date(expMs).toISOString(), deliveryRef, legalCompletenessStatus: DSAR_LEGAL_COMPLETENESS_STATUS };
}

/** F3 status: port op returning delivery status and ticket validity ONLY (never export payload). */
export async function statusOwnerDsarExport(
  deps: OwnerDsarDeps,
  input: unknown,
  opts: { nowMs: number; ticketKey: Buffer | string },
): Promise<DsarStatusAnswer> {
  const a = parseTicketRefArgs(input);
  if (!a) throw badRequest('INVALID_INPUT', 'DSAR status input is invalid');
  const sr = await verifySession(deps, a.sessionSid, a.sub);
  if (sr === 'UNAVAILABLE') throw new ApiError(503, 'DSAR_REQUESTER_CHECK_UNAVAILABLE', 'Requester session check is unavailable');
  if (sr !== 'OK') throw new ApiError(403, 'DSAR_REQUESTER_UNAUTHORIZED', 'Requester could not be verified');

  let row: DataRequestRowLike | null = null;
  try { row = await deps.findExport(a.requestId); } catch { throw new ApiError(503, 'DSAR_EXPORT_READ_UNAVAILABLE', 'Owner export status read is unavailable'); }
  if (!row || row.sub !== a.sub || row.kind !== 'EXPORT') return { requestId: a.requestId, status: null, expiresAt: null, expired: false, validTicket: false };

  const v = parseAndVerifyTicket(a.deliveryRef, a.requestId, a.sub, opts.ticketKey);
  const expMs = v.expMs;
  const expired = expMs === null ? false : opts.nowMs > expMs;
  const validTicket = v.okSig && expMs !== null && !expired;
  return { requestId: a.requestId, status: row.status, expiresAt: expMs !== null ? new Date(expMs).toISOString() : null, expired, validTicket };
}

/**
 * Owner-internal audited delivery helper (NOT registered on any port): full sanitized export leaves ONLY to the verified owner rights workflow.
 * All refusal classes (session mismatch, missing/other-sub row, tampered ticket, expired ticket) return the identical 403 code and message and audit once.
 */
export async function deliverOwnerDsarExport(
  deps: OwnerDsarDeps,
  input: unknown,
  opts: { nowMs: number; ticketKey: Buffer | string },
): Promise<Record<string, unknown>> {
  const a = parseTicketRefArgs(input);
  if (!a) throw new ApiError(400, 'INVALID_INPUT', 'Delivery input is invalid');
  const sr = await verifySession(deps, a.sessionSid, a.sub);
  let row: DataRequestRowLike | null = null;
  if (sr === 'OK') {
    try { row = await deps.findExport(a.requestId); } catch { row = null; }
  }
  const v = parseAndVerifyTicket(a.deliveryRef, a.requestId, a.sub, opts.ticketKey);
  const allowed = sr === 'OK' && row !== null && row.sub === a.sub && row.kind === 'EXPORT' && v.okSig && v.expMs !== null && opts.nowMs <= v.expMs;
  if (!allowed) {
    await auditBestEffort(deps, { actorSub: a.sub, action: 'dsar.export_delivery_refused', code: 'DSAR_DELIVERY_REFUSED', resourceId: a.requestId });
    throw new ApiError(403, 'DSAR_DELIVERY_REFUSED', 'Export delivery is refused');
  }
  await auditRequired(deps, { actorSub: a.sub, action: 'dsar.export_delivered', code: 'DELIVERED', resourceId: a.requestId });
  return scrubOwnerDsarExport(row!.result);
}
