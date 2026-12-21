/** Typed SDK errors with retry guidance. The wire shape is { error: { code, message, retry, status, requestId, details? } }. */
export type RetryGuidance =
  | { mode: 'never'; reason: string }
  | { mode: 'after_fix'; reason: string }
  | { mode: 'backoff'; baseMs: number; maxMs: number; maxAttempts: number; honourRetryAfter: boolean }
  | { mode: 'same_key'; reason: string };

interface ErrorDef { status: number; retry: RetryGuidance; message: string }
const backoff = (baseMs: number, maxAttempts = 5): RetryGuidance => ({ mode: 'backoff', baseMs, maxMs: 30_000, maxAttempts, honourRetryAfter: true });

export const ERROR_CATALOGUE = {
  VALIDATION_FAILED: { status: 400, retry: { mode: 'after_fix', reason: 'Correct the listed fields' }, message: 'The request is not valid.' },
  CLIENT_AUTHORITY_REJECTED: { status: 400, retry: { mode: 'after_fix', reason: 'Remove actor, organisation, branch, persona or subject fields: the server derives them' }, message: 'The request tried to set server-derived authority.' },
  UNAUTHENTICATED: { status: 401, retry: { mode: 'after_fix', reason: 'Refresh the session or credentials' }, message: 'Authentication is required.' },
  FORBIDDEN: { status: 403, retry: { mode: 'never', reason: 'The server policy denied the action' }, message: 'This action is not permitted.' },
  CONSENT_REQUIRED: { status: 403, retry: { mode: 'after_fix', reason: 'Ask the patient for consent through requestConsent' }, message: 'The patient has not granted this access.' },
  CONSENT_REVOKED: { status: 403, retry: { mode: 'never', reason: 'Consent was withdrawn; a new request is needed' }, message: 'Consent was withdrawn.' },
  /** Same body for a missing resource and for one in another tenant, to prevent enumeration. */
  NOT_FOUND: { status: 404, retry: { mode: 'never', reason: 'No such resource for this caller' }, message: 'Not found.' },
  UNSUPPORTED_BY_PRODUCT: { status: 501, retry: { mode: 'never', reason: 'This product does not offer the capability; see the capability exclusion' }, message: 'This product does not support the operation.' },
  UNSUPPORTED_CONTRACT_VERSION: { status: 400, retry: { mode: 'after_fix', reason: 'Use a supported contract version' }, message: 'The contract version is not supported.' },
  IDEMPOTENCY_KEY_REQUIRED: { status: 400, retry: { mode: 'after_fix', reason: 'Send an Idempotency-Key header' }, message: 'An idempotency key is required for this operation.' },
  IDEMPOTENCY_CONFLICT: { status: 409, retry: { mode: 'after_fix', reason: 'The key was used with a different request; use a new key' }, message: 'The idempotency key was already used with a different request.' },
  IDEMPOTENCY_IN_PROGRESS: { status: 409, retry: backoff(500, 4), message: 'The original request is still being processed.' },
  IDENTITY_CONFLICT: { status: 409, retry: { mode: 'never', reason: 'Resolve through resolveIdentityConflict; never auto-merge' }, message: 'The identity matches more than one record.' },
  ALREADY_LINKED: { status: 409, retry: { mode: 'same_key', reason: 'Safe: the link exists; read it back' }, message: 'The patient is already linked.' },
  QR_INVALID: { status: 400, retry: { mode: 'never', reason: 'Neutral answer for expired, replayed, forwarded or unknown codes' }, message: 'The code cannot be used.' },
  STEP_UP_REQUIRED: { status: 401, retry: { mode: 'after_fix', reason: 'Complete the step-up challenge' }, message: 'A fresh stronger authentication is required.' },
  RATE_LIMITED: { status: 429, retry: backoff(1000, 6), message: 'Too many requests.' },
  PRODUCT_UNAVAILABLE: { status: 503, retry: backoff(1000, 5), message: 'The product is temporarily unavailable.' },
  WEBHOOK_SIGNATURE_INVALID: { status: 401, retry: { mode: 'never', reason: 'Do not process the payload' }, message: 'The webhook signature is not valid.' },
  WEBHOOK_REPLAYED: { status: 409, retry: { mode: 'never', reason: 'Already processed or too old' }, message: 'The webhook was already processed or is too old.' },
  INTERNAL: { status: 500, retry: backoff(1000, 3), message: 'Unexpected error.' },
} as const satisfies Record<string, ErrorDef>;
export type SdkErrorCode = keyof typeof ERROR_CATALOGUE;

export interface SdkErrorBody { error: { code: SdkErrorCode; message: string; status: number; retry: RetryGuidance; requestId?: string; details?: unknown } }

export class PassportSdkError extends Error {
  readonly code: SdkErrorCode;
  readonly status: number;
  readonly retry: RetryGuidance;
  readonly requestId?: string;
  readonly details?: unknown;
  constructor(code: SdkErrorCode, opts: { message?: string; requestId?: string; details?: unknown } = {}) {
    const def: ErrorDef = ERROR_CATALOGUE[code];
    super(opts.message ?? def.message);
    this.name = 'PassportSdkError';
    this.code = code; this.status = def.status; this.retry = def.retry; this.requestId = opts.requestId; this.details = opts.details;
  }
  toBody(): SdkErrorBody { return { error: { code: this.code, message: this.message, status: this.status, retry: this.retry, requestId: this.requestId, details: this.details } }; }
  static fromBody(b: unknown): PassportSdkError {
    const e = (b as SdkErrorBody | undefined)?.error;
    if (e && typeof e.code === 'string' && e.code in ERROR_CATALOGUE) return new PassportSdkError(e.code, { message: e.message, requestId: e.requestId, details: e.details });
    return new PassportSdkError('INTERNAL', { message: 'Unrecognised error body' });
  }
}
export const isRetryable = (e: PassportSdkError): boolean => e.retry.mode === 'backoff' || e.retry.mode === 'same_key';
/** Delay before attempt n (1-based after the first failure): exponential, capped, full jitter via the injected random, Retry-After wins. */
export function retryDelayMs(e: PassportSdkError, attempt: number, rand: () => number = Math.random, retryAfterMs?: number): number | null {
  if (e.retry.mode === 'same_key') return attempt <= 3 ? 250 * attempt : null;
  if (e.retry.mode !== 'backoff') return null;
  if (attempt > e.retry.maxAttempts) return null;
  if (e.retry.honourRetryAfter && retryAfterMs !== undefined && retryAfterMs >= 0) return Math.min(retryAfterMs, e.retry.maxMs);
  return Math.floor(rand() * Math.min(e.retry.maxMs, e.retry.baseMs * 2 ** (attempt - 1)));
}
