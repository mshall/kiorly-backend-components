// Verbatim copy of @kiorly/sync 0.1.0 `packages/sync/src/contract.ts` (business-mobile origin/main c4ccd9140b56), used ONLY to prove that this kit's HTTP answers
// are classified by the real client rules. Test file: not exported, not a runtime dependency. If the client contract changes, refresh this copy and re-run the suite.
/**
 * The revision and idempotency contract between a Kiorly client and a Kiorly backend (CAP-04), as types and pure helpers.
 * The same text is proposed to `kiorly-backend-components` as a sync-contract entry (see docs/BACKEND_COMPONENTS_PROPOSAL.md).
 * Nothing here sends a request: a transport adapter owned by the app does, and uses these helpers to build headers and read answers.
 */

export const SYNC_CONTRACT_VERSION = 1;
/** Sent with every replayed write. Same value on every retry of the same operation. */
export const IDEMPOTENCY_KEY_HEADER = "Idempotency-Key";
/** Revision the user edited from (class C and D with a base revision). The server compares it with the stored revision atomically with the write. */
export const BASE_REVISION_HEADER = "X-Kiorly-Base-Revision";
/** Revision of the record after the write (response). */
export const REVISION_HEADER = "X-Kiorly-Revision";
/** `true` on a response that repeats the stored result of an earlier request with the same key (the write was NOT applied again). */
export const REPLAYED_HEADER = "X-Kiorly-Idempotent-Replay";
export const CONTRACT_VERSION_HEADER = "X-Kiorly-Sync-Contract";

/** Proposal: how long a server keeps an idempotency record. Longer than the longest time an operation may wait on a device (MAX_OP_AGE_MS). */
export const PROPOSED_IDEMPOTENCY_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
/** An operation older than this is parked for a person instead of replayed, so a key can never outlive its server-side record. */
export const MAX_OP_AGE_MS = 30 * 24 * 60 * 60 * 1000;

export type SyncMethod = "POST" | "PUT" | "PATCH" | "DELETE";

/** What the engine hands to the transport port for one attempt. */
export interface SyncRequest {
  readonly opId: string;
  readonly product: string;
  readonly method: SyncMethod;
  readonly path: string;
  readonly body?: unknown;
  /** Present on every request; identical on every attempt of the same operation. */
  readonly idempotencyKey: string;
  /** Revision the user started from, or null (new record: the server validates and the key de-duplicates). */
  readonly baseRevision: string | null;
  /** 1 for the first attempt. */
  readonly attempt: number;
  readonly opClass: "B" | "C" | "D";
  readonly kind?: string;
}

/** Headers for one request. The body and path are the app transport's business. */
export function buildSyncHeaders(req: Pick<SyncRequest, "idempotencyKey" | "baseRevision">): Record<string, string> {
  const h: Record<string, string> = { [IDEMPOTENCY_KEY_HEADER]: req.idempotencyKey, [CONTRACT_VERSION_HEADER]: String(SYNC_CONTRACT_VERSION) };
  if (req.baseRevision != null) h[BASE_REVISION_HEADER] = req.baseRevision;
  return h;
}

/* ---- conflict envelope ------------------------------------------------------------------------------------------------------------- */

export const CONFLICT_SCHEMA = "kiorly.sync.conflict/1";
export type ConflictCode = "REVISION_MISMATCH" | "RESOURCE_GONE" | "ALREADY_FINAL" | "STATE_TRANSITION_INVALID" | "OP_STALE" | "UNPARSEABLE";
export const CONFLICT_CODES: readonly ConflictCode[] = ["REVISION_MISMATCH", "RESOURCE_GONE", "ALREADY_FINAL", "STATE_TRANSITION_INVALID", "OP_STALE", "UNPARSEABLE"];
export type Resolution = "keepMine" | "retry" | "discard";
const RESOLUTIONS: readonly Resolution[] = ["keepMine", "retry", "discard"];

/**
 * Typed answer of a server that did not apply a write because the record is not in the state the user started from.
 * The device parks the operation for a person; nothing here ever overwrites the server copy.
 * `serverState` is the current server copy for the resolution screen: it is PHI-bearing, stored encrypted with the queue, and never logged or sent to telemetry.
 */
export interface ConflictEnvelope {
  readonly schema: typeof CONFLICT_SCHEMA;
  readonly code: ConflictCode;
  readonly resource?: { readonly type: string; readonly id: string };
  readonly baseRevision: string | null;
  readonly serverRevision: string | null;
  readonly serverState?: unknown;
  /** Names of the fields that differ, never values. */
  readonly fields?: readonly string[];
  /** What the server allows a person to decide. Narrowed again on the device (`effectiveResolutions`). */
  readonly allowedResolutions?: readonly Resolution[];
}

const isRec = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const rev = (v: unknown): string | null => (typeof v === "string" && v.length > 0 && v.length <= 200 ? v : typeof v === "number" && Number.isFinite(v) ? String(v) : null);

/** Reads a server conflict body. Never throws. A body that is not a valid envelope becomes `UNPARSEABLE`: the operation is still parked, never retried or overwritten. */
export function parseConflictEnvelope(raw: unknown): ConflictEnvelope {
  if (!isRec(raw) || raw.schema !== CONFLICT_SCHEMA || !CONFLICT_CODES.includes(raw.code as ConflictCode) || raw.code === "UNPARSEABLE") {
    return { schema: CONFLICT_SCHEMA, code: "UNPARSEABLE", baseRevision: null, serverRevision: null, ...(raw !== undefined && raw !== null ? { serverState: raw } : {}) };
  }
  const res = isRec(raw.resource) && typeof raw.resource.type === "string" && typeof raw.resource.id === "string" ? { type: raw.resource.type, id: raw.resource.id } : undefined;
  const fields = Array.isArray(raw.fields) ? raw.fields.filter((f): f is string => typeof f === "string").slice(0, 100) : undefined;
  const allowed = Array.isArray(raw.allowedResolutions) ? raw.allowedResolutions.filter((r): r is Resolution => RESOLUTIONS.includes(r as Resolution)) : undefined;
  return {
    schema: CONFLICT_SCHEMA, code: raw.code as ConflictCode, ...(res ? { resource: res } : {}),
    baseRevision: rev(raw.baseRevision), serverRevision: rev(raw.serverRevision),
    ...(raw.serverState !== undefined ? { serverState: raw.serverState } : {}), ...(fields ? { fields } : {}), ...(allowed ? { allowedResolutions: allowed } : {}),
  };
}

/** The envelope the engine builds itself when the device (not the server) parks an operation. */
export const localConflict = (code: ConflictCode, baseRevision: string | null = null): ConflictEnvelope => ({ schema: CONFLICT_SCHEMA, code, baseRevision, serverRevision: null });

/**
 * What a person may choose for a parked operation. The server's list is a ceiling: the device only ever narrows it.
 * - A finalised, deleted or invalid-transition record can only be discarded: no choice overwrites it.
 * - `keepMine` (the person decides their edit wins) exists only for REVISION_MISMATCH, and for a clinical operation only when the server lists it explicitly.
 * - A stale or unreadable conflict can be retried (the base-revision check stays, so it parks again if the record moved) or discarded.
 */
export function effectiveResolutions(env: ConflictEnvelope, op: { clinical?: boolean } = {}): readonly Resolution[] {
  let base: Resolution[];
  switch (env.code) {
    case "REVISION_MISMATCH": base = op.clinical && !env.allowedResolutions?.includes("keepMine") ? ["retry", "discard"] : ["keepMine", "retry", "discard"]; break;
    case "OP_STALE": case "UNPARSEABLE": base = ["retry", "discard"]; break;
    default: base = ["discard"];
  }
  return env.allowedResolutions ? base.filter((r) => env.allowedResolutions!.includes(r) || r === "discard") : base;
}

/* ---- response model ---------------------------------------------------------------------------------------------------------------- */

/** The only answers the engine understands from a transport. Anything else is read as `retry` with code TRANSPORT_ERROR. */
export type SyncResponse =
  | { readonly status: "applied"; readonly revision?: string | null; readonly replayed?: boolean }
  | { readonly status: "conflict"; readonly envelope: unknown }
  | { readonly status: "rejected"; readonly code: string; readonly httpStatus?: number }
  | { readonly status: "retry"; readonly code?: string; readonly httpStatus?: number; readonly retryAfterMs?: number | null }
  | { readonly status: "auth" }
  | { readonly status: "offline" };

const header = (h: Readonly<Record<string, string | undefined>> | undefined, name: string): string | undefined => {
  if (!h) return undefined;
  const k = Object.keys(h).find((x) => x.toLowerCase() === name.toLowerCase());
  return k ? h[k] : undefined;
};

/** Parses `Retry-After` (seconds or an HTTP date). null when absent or unreadable; never negative. */
export function parseRetryAfter(value: string | undefined, nowMs: number = Date.now()): number | null {
  if (!value) return null;
  const s = value.trim();
  if (/^\d+$/.test(s)) return Math.min(Number(s), 86_400) * 1000;
  const t = Date.parse(s);
  return Number.isFinite(t) ? Math.max(0, t - nowMs) : null;
}

/**
 * Reference mapping from an HTTP answer to a SyncResponse, for the app's transport adapter.
 * - 2xx: applied (revision header; the replay header says the stored result was repeated).
 * - 409 and 412: conflict (body = envelope), except a reused idempotency key, which is a client bug and is rejected, never retried.
 * - 401: auth (the queue waits for sign-in, nothing is lost). 403, 422 and other 4xx: rejected (needs a person). 428: rejected (a base revision is required).
 * - 408, 425, 429 and 5xx: retry (Retry-After is a floor for the wait).
 */
export function classifyHttpResponse(r: { status: number; headers?: Readonly<Record<string, string | undefined>>; body?: unknown }, nowMs?: number): SyncResponse {
  const s = r.status;
  if (s >= 200 && s < 300) return { status: "applied", revision: header(r.headers, REVISION_HEADER) ?? null, replayed: header(r.headers, REPLAYED_HEADER)?.toLowerCase() === "true" };
  const code = isRec(r.body) && typeof r.body.code === "string" ? r.body.code.slice(0, 64) : undefined;
  if (s === 409 || s === 412) {
    if (code === "IDEMPOTENCY_KEY_REUSED") return { status: "rejected", code, httpStatus: s };
    return { status: "conflict", envelope: r.body };
  }
  if (s === 401) return { status: "auth" };
  if (s === 428) return { status: "rejected", code: "PRECONDITION_REQUIRED", httpStatus: s };
  if (s === 408 || s === 425 || s === 429 || s >= 500) return { status: "retry", httpStatus: s, code: code ?? `HTTP_${s}`, retryAfterMs: parseRetryAfter(header(r.headers, "Retry-After"), nowMs) };
  if (s >= 400) return { status: "rejected", code: code ?? `HTTP_${s}`, httpStatus: s };
  return { status: "retry", httpStatus: s, code: "TRANSPORT_ERROR" };
}
