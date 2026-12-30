/**
 * Q-716 F1 owner complete Passport redeem rule (`passportRedeemComplete` on `patient-identity` port). Pure orchestrator over injected owner services:
 *  1. Closed JSON input carrying the signed partner request envelope (`headers`, `method` POST, `originalUrl`, exact signed `rawBody` string). Redeem
 *     fields are parsed FROM that signed `rawBody` so caller cannot sign one body and redeem different fields. Strict token/product shape validated first.
 *  2. Owner `authenticate` callback verifies partner HMAC signature, one-time nonce and rate limits and derives `orgRef`/`product` ONLY from authenticated
 *     credentials (never from body or caller headers alone). Result principal must carry string `orgRef` and `product` or we fail closed 503 before redeem.
 *  3. Before `authenticate`/`executeRedeem`: `kiorly.health_passport` flag asserted via injected `assertFlagEnabled` (absent checker, OFF or throwing source fail
 *     closed 403 FEATURE_DISABLED). `originalUrl` pathname pinned to `/api/v1/partner/passport/redeem`. `nationalIdFull` is never releasable; a non-empty
 *     `requestedFields` leaving nothing releasable fails 400 `PASSPORT_FIELDS_EMPTY` before `executeRedeem` (token never consumed). `requestedFields` passed to
 *     `redeem` is ALWAYS an explicit non-empty array (never `undefined` defaults widening). `nationalIdLast4` is an explicit legitimate passport field (4 digits only).
 *  4. Answer is rebuilt from an explicit allowlist (`name`, `dob`, `sex`, `phone`, and `nationalIdLast4` as `/^\d{4}$/` only), `kxpr_` opaque reference and safe
 *     enum/code strings only. `nationalIdFull` never crosses as a value; if requested, `'nationalIdFull'` appears as a fixed withheld CODE string only.
 *     Domain refusal status and code are preserved via `toSafeApiError` with fixed generic message (never echoes raw error message, token or cause).
 */
import { badRequest, forbidden, ApiError } from '../common/errors';
import { PASSPORT_FIELDS, PASSPORT_PRODUCTS } from './passport-core';
const SAFE_CODE_RE = /^[A-Z][A-Z0-9_]{1,63}$/;
const isPlainObj = (v: unknown): v is Record<string, unknown> => {
  if (!v || typeof v !== 'object' || Array.isArray(v)) return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
};
function readClosedFields(x: unknown, required: readonly string[], optional: readonly string[] = []): Record<string, unknown> | null {
  try {
    if (!isPlainObj(x)) return null;
    const ks = Object.keys(x);
    if (ks.length < required.length || ks.length > required.length + optional.length) return null;
    if (!required.every((k) => ks.includes(k)) || !ks.every((k) => required.includes(k) || optional.includes(k))) return null;
    const out: Record<string, unknown> = {};
    for (const k of [...required, ...optional]) if (ks.includes(k)) out[k] = x[k];
    return out;
  } catch { return null; }
}
function toSafeApiError(e: unknown, fallbackStatus: number, fallbackCode: string, fixedMessage: string): ApiError {
  try {
    if (e instanceof ApiError) {
      const st = e.getStatus();
      const code = typeof e.code === 'string' && SAFE_CODE_RE.test(e.code) ? e.code : fallbackCode;
      let extra: Record<string, unknown> | undefined;
      if (st === 429) {
        const gr = typeof e.getResponse === 'function' ? e.getResponse() : null;
        const ra = gr && typeof gr === 'object' ? (gr as Record<string, unknown>).retryAfterSec : undefined;
        if (typeof ra === 'number' && Number.isInteger(ra) && ra >= 1 && ra <= 3600) extra = { retryAfterSec: ra };
      }
      if (Number.isInteger(st) && st >= 400 && st < 600) return new ApiError(st, code, fixedMessage, extra);
    }
  } catch { /* fixed fallback */ }
  return new ApiError(fallbackStatus, fallbackCode, fixedMessage);
}

export const PASSPORT_HEALTH_FLAG_KEY = 'kiorly.health_passport';
export const PASSPORT_REDEEM_PATH = '/api/v1/partner/passport/redeem';
const SAFE_RELEASED_FIELDS = ['name', 'dob', 'sex', 'phone', 'nationalIdLast4'] as const;
const SAFE_DEFAULT_REQUESTED = ['name', 'dob', 'sex', 'phone'] as const;
const KNOWN_STATUSES = new Set(['GRANTED', 'PENDING_PATIENT_APPROVAL', 'DENIED', 'EXPIRED', 'REVOKED', 'ALREADY_DELIVERED']);
const FIELD_CODE_RE = /^[A-Za-z][A-Za-z0-9_]{1,39}$/;

export interface CleanPartnerAuthReq { headers: Record<string, string>; method: string; originalUrl: string; rawBody: Buffer }
export interface CleanRedeemInput {
  token: string;
  providerProduct: string;
  requestedFields?: string[];
  purpose?: string;
  providerName?: string;
}
export interface OwnerRedeemResult { http: number; body: Record<string, unknown> }

function cleanRequestedFields(v: unknown): { fields: string[]; nationalFullRequested: boolean; invalid: boolean } {
  if (v === undefined) return { fields: [...SAFE_DEFAULT_REQUESTED], nationalFullRequested: false, invalid: false };
  if (!Array.isArray(v) || v.length > 20 || !v.every((x) => typeof x === 'string' && x.length <= 40)) return { fields: [], nationalFullRequested: false, invalid: true };
  if (v.length === 0) return { fields: [...SAFE_DEFAULT_REQUESTED], nationalFullRequested: false, invalid: false };
  let nationalFullRequested = false;
  const out: string[] = [];
  for (const raw of v as string[]) {
    if (raw === 'nationalIdFull') { nationalFullRequested = true; continue; }
    if ((SAFE_RELEASED_FIELDS as readonly string[]).includes(raw) && !out.includes(raw)) out.push(raw);
  }
  return { fields: out, nationalFullRequested, invalid: false };
}

function cleanFieldValue(key: string, v: unknown): unknown {
  if (key === 'name') {
    if (!v || typeof v !== 'object' || Array.isArray(v)) return undefined;
    const o = v as Record<string, unknown>;
    const ar = o.ar === null ? null : (typeof o.ar === 'string' && o.ar.length <= 120 ? o.ar : undefined);
    const en = o.en === null ? null : (typeof o.en === 'string' && o.en.length <= 120 ? o.en : undefined);
    if ((ar === undefined && en === undefined) || ar === undefined || en === undefined) return undefined;
    return { ar, en };
  }
  if (key === 'nationalIdLast4') return typeof v === 'string' && /^\d{4}$/.test(v) ? v : undefined;
  if (typeof v !== 'string' || v.length < 1 || v.length > 64) return undefined;
  if (key === 'dob') return /^\d{4}-\d{2}-\d{2}$/.test(v) ? v : undefined;
  if (key === 'phone') return v.length <= 32 ? v : undefined;
  if (key === 'sex') return v.length <= 32 ? v : undefined;
  return undefined;
}

function sanitizeRedeemBody(rawBody: unknown, nationalFullRequested: boolean, requestedFields: readonly string[]): Record<string, unknown> {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) throw new ApiError(502, 'PASSPORT_OWNER_ANSWER_MALFORMED', 'Owner redeem answer invalid');
  const b = rawBody as Record<string, unknown>;
  const status = typeof b.status === 'string' && KNOWN_STATUSES.has(b.status) ? b.status : undefined;
  if (!status) throw new ApiError(502, 'PASSPORT_OWNER_ANSWER_MALFORMED', 'Owner redeem answer invalid');

  const out: Record<string, unknown> = { status };
  if (b.fields && typeof b.fields === 'object' && !Array.isArray(b.fields)) {
    const rf = b.fields as Record<string, unknown>;
    const fields: Record<string, unknown> = {};
    for (const k of SAFE_RELEASED_FIELDS) {
      if (requestedFields.includes(k) && Object.prototype.hasOwnProperty.call(rf, k)) {
        const cv = cleanFieldValue(k, rf[k]);
        if (cv !== undefined) fields[k] = cv;
      }
    }
    out.fields = fields;
  }
  const gf = Array.isArray(b.grantedFields) ? (b.grantedFields as unknown[]).filter((x): x is string => typeof x === 'string' && requestedFields.includes(x) && (SAFE_RELEASED_FIELDS as readonly string[]).includes(x)) : [];
  out.grantedFields = [...new Set(gf)];

  const withheld = new Set<string>();
  for (const arr of [b.withheldFields, b.notGrantedFields]) {
    if (Array.isArray(arr)) for (const c of arr) {
      if (typeof c === 'string' && FIELD_CODE_RE.test(c) && (PASSPORT_FIELDS as readonly string[]).includes(c)) withheld.add(c);
    }
  }
  if (nationalFullRequested) withheld.add('nationalIdFull');
  out.withheldFields = [...withheld].sort();

  if (typeof b.kiorlyPatientRef === 'string' && /^kxpr_[A-Za-z0-9_-]{16,48}$/.test(b.kiorlyPatientRef)) out.kiorlyPatientRef = b.kiorlyPatientRef;
  if (b.subjectKind === 'SELF' || b.subjectKind === 'DEPENDANT') out.subjectKind = b.subjectKind;
  if (b.contactIsGuardian === true) out.contactIsGuardian = true;
  if (b.purpose === 'IDENTITY_SHARE' || b.purpose === 'CHECK_IN') out.purpose = b.purpose;
  if (status === 'PENDING_PATIENT_APPROVAL' && typeof b.approvalId === 'string' && /^[A-Za-z0-9_-]{4,64}$/.test(b.approvalId)) out.approvalId = b.approvalId;
  if (typeof b.expiresAt === 'string' && Number.isFinite(Date.parse(b.expiresAt)) && b.expiresAt.length <= 40) out.expiresAt = b.expiresAt;
  if (typeof b.pollAfterSeconds === 'number' && Number.isInteger(b.pollAfterSeconds) && b.pollAfterSeconds >= 1 && b.pollAfterSeconds <= 60) out.pollAfterSeconds = b.pollAfterSeconds;
  return out;
}

export async function runOwnerPassportRedeem<P extends { orgRef: string; product: string }>(
  deps: {
    authenticate(req: CleanPartnerAuthReq): Promise<P>;
    executeRedeem(a: P, input: CleanRedeemInput): Promise<{ http: number; body: Record<string, unknown> }>;
    /** Assert-style: must resolve without throwing to allow `kiorly.health_passport`; throws when flag OFF/unavailable. Missing callback fails closed. */
    assertFlagEnabled?(key: string, ctx?: { market?: string }): Promise<void>;
  },
  input: unknown,
): Promise<OwnerRedeemResult> {
  const f = readClosedFields(input, ['headers', 'method', 'originalUrl', 'rawBody']);
  if (!f) throw badRequest('INVALID_INPUT', 'Passport redeem input is invalid');

  let headers: Record<string, string> | null = null;
  try {
    if (!f.headers || typeof f.headers !== 'object' || Array.isArray(f.headers)) throw new Error('bad headers');
    const h = f.headers as Record<string, unknown>;
    const ks = Object.keys(h);
    if (ks.length < 1 || ks.length > 20) throw new Error('bad header count');
    const cleanH: Record<string, string> = {};
    for (const k of ks) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') throw new Error('bad header key');
      const v = h[k];
      if (typeof v !== 'string' || v.length > 512) throw new Error('bad header val');
      cleanH[k.toLowerCase()] = v;
    }
    headers = cleanH;
  } catch { headers = null; }

  const method = f.method === 'POST' ? f.method : undefined;
  const rawUrl = typeof f.originalUrl === 'string' && f.originalUrl.startsWith('/') && f.originalUrl.length <= 300 ? f.originalUrl : undefined;
  const originalUrl = rawUrl && rawUrl.split('?')[0] === PASSPORT_REDEEM_PATH ? rawUrl : undefined;
  const rawBody = typeof f.rawBody === 'string' && f.rawBody.length <= 65_536 ? f.rawBody : undefined;
  if (!headers || !method || !originalUrl || rawBody === undefined) throw badRequest('INVALID_INPUT', 'Passport redeem input is invalid');

  let parsedBody: unknown;
  try { parsedBody = JSON.parse(rawBody); } catch { throw badRequest('INVALID_INPUT', 'Passport redeem body is not JSON'); }
  if (!parsedBody || typeof parsedBody !== 'object' || Array.isArray(parsedBody)) throw badRequest('INVALID_INPUT', 'Passport redeem body invalid');
  const rb = parsedBody as Record<string, unknown>;
  let cleanRedeem: CleanRedeemInput;
  let nationalFullRequested = false;
  try {
    const token = typeof rb.token === 'string' && rb.token.trim().length > 0 && rb.token.length <= 4096 ? rb.token : undefined;
    const providerProduct = typeof rb.providerProduct === 'string' && (PASSPORT_PRODUCTS as readonly string[]).includes(rb.providerProduct) ? rb.providerProduct : undefined;
    const reqF = cleanRequestedFields(rb.requestedFields);
    const purpose = rb.purpose === undefined ? undefined : (typeof rb.purpose === 'string' && rb.purpose.length <= 32 ? rb.purpose : undefined);
    const providerName = rb.providerName === undefined ? undefined : (typeof rb.providerName === 'string' && rb.providerName.length <= 80 ? rb.providerName : undefined);
    if (!token || !providerProduct || reqF.invalid || (rb.purpose !== undefined && purpose === undefined) || (rb.providerName !== undefined && providerName === undefined)) {
      throw badRequest('INVALID_INPUT', 'Passport redeem body fields invalid');
    }
    if (!reqF.fields.length) throw badRequest('PASSPORT_FIELDS_EMPTY', 'requestedFields names no field this deployment can release');
    cleanRedeem = {
      token,
      providerProduct,
      requestedFields: [...reqF.fields],
      ...(purpose !== undefined ? { purpose } : {}),
      ...(providerName !== undefined ? { providerName } : {}),
    };
    nationalFullRequested = reqF.nationalFullRequested;
  } catch (e) {
    if (e instanceof ApiError) throw e;
    throw badRequest('INVALID_INPUT', 'Passport redeem body invalid');
  }

  if (typeof deps.assertFlagEnabled !== 'function') throw forbidden('FEATURE_DISABLED', 'This capability is temporarily unavailable.');
  const market = /^[A-Z]{2}$/.test(headers['x-kiorly-market'] ?? '') ? headers['x-kiorly-market'] : 'EG';
  try { await deps.assertFlagEnabled(PASSPORT_HEALTH_FLAG_KEY, { market }); } catch (e) {
    throw toSafeApiError(e, 403, 'FEATURE_DISABLED', 'This capability is temporarily unavailable.');
  }

  let principal: P;
  try {
    principal = await deps.authenticate({ headers, method, originalUrl, rawBody: Buffer.from(rawBody, 'utf8') });
  } catch (e) {
    throw toSafeApiError(e, 401, 'PARTNER_UNAUTHORIZED', 'Partner request could not be authenticated');
  }
  if (!principal || typeof principal.orgRef !== 'string' || !principal.orgRef || typeof principal.product !== 'string' || !principal.product) {
    throw new ApiError(503, 'PARTNER_AUTH_INVALID', 'Partner authentication result is invalid');
  }

  let rawResult: { http: number; body: Record<string, unknown> };
  try { rawResult = await deps.executeRedeem(principal, cleanRedeem); } catch (e) {
    throw toSafeApiError(e, 503, 'PASSPORT_OWNER_REDEEM_UNAVAILABLE', 'Owner passport operation is unavailable');
  }
  if (!rawResult || (rawResult.http !== 200 && rawResult.http !== 202)) throw new ApiError(502, 'PASSPORT_OWNER_ANSWER_MALFORMED', 'Owner redeem answer invalid');
  return { http: rawResult.http, body: sanitizeRedeemBody(rawResult.body, nationalFullRequested, cleanRedeem.requestedFields ?? SAFE_DEFAULT_REQUESTED) };
}
