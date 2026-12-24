import { KiorlyHttpError, KiorlyTransientError } from '../common/clinic-link';

/**
 * Error codes of the Clinic `/direct/v1` API (W172, AH-C2.c). One table, mirrored in `Docs/KIORLY_CONNECTOR.md` (Direct channel) of the Clinic repository.
 * `retry`: NO = definitive answer, do not repeat unchanged; SAME_KEY = safe to repeat with the SAME Idempotency-Key; LATER = retry after `retryAfterSeconds`;
 * CHANGE = change the request (another slot, another key) first.
 */
export const DIRECT_ERROR_CODES = {
  IDEMPOTENCY_KEY_REQUIRED: { status: 400, retry: 'CHANGE' },
  IDEMPOTENCY_KEY_REUSED: { status: 409, retry: 'CHANGE' },
  SLOT_TAKEN: { status: 409, retry: 'CHANGE' }, // body.alternatives = the 3 nearest free slots
  FEATURE_DISABLED: { status: 403, retry: 'NO' },
  DIRECT_SITE_CLINIC_NOT_ALLOWED: { status: 403, retry: 'NO' },
  DIRECT_CLINIC_UNAVAILABLE: { status: 403, retry: 'NO' },
  DIRECT_CLINICIAN_UNAVAILABLE: { status: 403, retry: 'NO' },
  OUT_OF_COVERAGE: { status: 422, retry: 'CHANGE' },
  VISIT_ADDRESS_REQUIRED: { status: 422, retry: 'CHANGE' },
  DISTRICT_REQUIRED: { status: 400, retry: 'CHANGE' },
  MIN_NOTICE: { status: 400, retry: 'CHANGE' },
  BEYOND_HORIZON: { status: 400, retry: 'CHANGE' },
  BOOKING_NOT_CHANGEABLE: { status: 422, retry: 'NO' },
  CANCELLATION_WINDOW_CLOSED: { status: 422, retry: 'NO' },
  RESCHEDULE_WINDOW_CLOSED: { status: 422, retry: 'NO' },
  RESCHEDULE_LIMIT_REACHED: { status: 422, retry: 'NO' },
  CLINIC_PAUSED: { status: 503, retry: 'LATER' }, // Retry-After 60; read and cancel stay open
  CLINIC_SYSTEM_BUSY: { status: 503, retry: 'LATER' }, // Retry-After 2
} as const;

export type DirectErrorCode = keyof typeof DIRECT_ERROR_CODES;
export type DirectErrorKind =
  | { kind: 'DEFINITIVE'; code: string | undefined; status: number; alternatives?: unknown[] }
  | { kind: 'RETRY_SAME_KEY'; reason: 'TIMEOUT' | 'NETWORK' | 'HTTP_5XX' | 'CIRCUIT_OPEN'; code?: string; retryAfterSeconds?: number }
  | { kind: 'RETRY_LATER'; code: string; retryAfterSeconds: number };

/**
 * Classify what a `direct*` call threw, so a provider site decides without parsing messages:
 *  - DEFINITIVE: the Clinic answered 4xx; do not repeat unchanged (SLOT_TAKEN carries `alternatives`).
 *  - RETRY_LATER: CLINIC_PAUSED / CLINIC_SYSTEM_BUSY (the Clinic said when).
 *  - RETRY_SAME_KEY: outcome unknown (timeout, network, other 5xx, open circuit): repeat with the SAME Idempotency-Key; the Clinic returns the committed result, never a second booking.
 * Anything else is rethrown by returning null (a programming error, not a channel outcome).
 */
export function directErrorKind(e: unknown): DirectErrorKind | null {
  if (e instanceof KiorlyHttpError) {
    const alternatives = Array.isArray(e.body?.alternatives) ? (e.body.alternatives as unknown[]) : undefined;
    return { kind: 'DEFINITIVE', code: e.code, status: e.status, ...(alternatives ? { alternatives } : {}) };
  }
  if (e instanceof KiorlyTransientError) {
    if (e.code === 'CLINIC_PAUSED' || e.code === 'CLINIC_SYSTEM_BUSY') return { kind: 'RETRY_LATER', code: e.code, retryAfterSeconds: e.retryAfterSeconds ?? (e.code === 'CLINIC_PAUSED' ? 60 : 2) };
    return { kind: 'RETRY_SAME_KEY', reason: e.kind, ...(e.code ? { code: e.code } : {}), ...(e.retryAfterSeconds ? { retryAfterSeconds: e.retryAfterSeconds } : {}) };
  }
  return null;
}
