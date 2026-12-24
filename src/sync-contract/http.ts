import { CONTRACT_VERSION_HEADER, REPLAYED_HEADER, REVISION_HEADER, SYNC_CONTRACT_VERSION } from './types';
import type { HttpResponse, SyncOutcome } from './types';

/**
 * The ONE HTTP answer per outcome, shaped for `classifyHttpResponse` of `@kiorly/sync` 0.1.0:
 * - applied: the stored status (2xx) with `X-Kiorly-Revision`, and `X-Kiorly-Idempotent-Replay: true` only on a replay.
 * - conflict: 409 with the envelope as the body (the client parks the operation for a person).
 * - key_reused: 409 `{code: IDEMPOTENCY_KEY_REUSED}` (the client rejects it and never retries: a client bug).
 * - in_flight: 503 + `Retry-After` (the client retries with backoff). It is deliberately NOT a 409, which the client would read as a conflict.
 * - precondition_required: 428 `PRECONDITION_REQUIRED` (rejected). refused: the typed 4xx. invalid_request: 400 (rejected).
 * The body of every non-conflict error is `{code}` only: no message, no echo of anything the client sent.
 */
export function toHttpResponse(o: SyncOutcome): HttpResponse {
  const base = { [CONTRACT_VERSION_HEADER]: String(SYNC_CONTRACT_VERSION) };
  switch (o.kind) {
    case 'applied': {
      const headers: Record<string, string> = { ...base };
      if (o.result.revision !== null) headers[REVISION_HEADER] = o.result.revision;
      if (o.replayed) headers[REPLAYED_HEADER] = 'true';
      return { status: o.result.status, headers, ...(o.result.body !== undefined && o.result.status !== 204 ? { body: o.result.body } : {}) };
    }
    case 'conflict': return { status: 409, headers: base, body: o.envelope };
    case 'key_reused': return { status: 409, headers: base, body: { code: 'IDEMPOTENCY_KEY_REUSED' } };
    case 'in_flight': return { status: 503, headers: { ...base, 'Retry-After': '1' }, body: { code: 'IDEMPOTENCY_IN_FLIGHT' } };
    case 'precondition_required': return { status: 428, headers: base, body: { code: 'PRECONDITION_REQUIRED' } };
    case 'refused': return { status: o.httpStatus, headers: base, body: { code: o.code } };
    case 'invalid_request': return { status: 400, headers: base, body: { code: o.code } };
  }
}
