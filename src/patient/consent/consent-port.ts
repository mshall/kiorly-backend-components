/**
 * Consent read port contract (AH-C2 criterion 10, task T3). Leaf module: no Prisma, no Nest module, no clock or network read at import.
 *
 * What it is: the typed shape of the ONE read a service that does not own the consent tables makes ("what is the effective consent of this subject for this purpose"),
 * the owner's ordering rule as a pure helper, an owner-side implementation over a row source, and the consumer step that turns every failure into a deny.
 *
 * Owner rule (`ConsentService.hasConsent` / `states`, same file family): the effective state of `(sub, purpose)` is the LATEST row ordered by `createdAt desc, id desc`.
 * `compareConsentRows` and `latestConsentRow` are that rule, so a second implementation (for example a Marketplace query ordered by `createdAt` only, finding C10-1) cannot
 * drift: two rows with equal `createdAt` are decided by `id`, in code-unit order (the same order PostgreSQL gives lower-case ASCII ids such as cuid; UNVERIFIED for other collations).
 *
 * Extension point reused, nothing duplicated: the existing `patient-identity` port definition already names a `consentCheck` op (`common/ports/port-definitions.ts`); this file only
 * types the answer. The op (`CONSENT_PORT`, `effectiveConsent`) is registered on `patient-identity` in `port-definitions.ts` and `shared-port-handlers.ts` (Q-314, owner `PatientService.effectiveConsentRead`). The unrelated
 * `ConsentScopePort` (`common/ports/consent-scope.port.ts`, Marketplace record-sharing revocation) is a different read and is left untouched.
 *
 * Fail closed: unknown subject, input that is not valid, timeout, any throw (typed or not) and any malformed answer all become `allowed: false`. Errors carry a fixed code and a fixed
 * message: never the subject, the purpose, a row or a cause (no PHI, no identifier in an error or a log line; this module logs nothing).
 */
import { ApiError } from '../../common/errors';

/** Registration of the op in the `patient-identity` port definition (registered on `patient-identity` by Q-314). */
export const CONSENT_PORT = { port: 'patient-identity', op: 'effectiveConsent', mutating: false, timeoutMs: 3000 } as const;

/** The only fields an answer may carry. Anything else is a contract change (class F for a replica). */
export const CONSENT_ANSWER_FIELDS = ['known', 'granted', 'version', 'asOf'] as const;
/**
 * PROPOSAL (UNVERIFIED until the owner and the T1 harness accept it): a replica of `ConsentRecord` keeps ONE row per `(subRef, purpose)` with exactly these fields, a subset of the
 * answer fields (a replica row existing means the subject is known). No row id, no `createdAt`, no source, no `ipHash`, no `evidence`, no text, no free field.
 */
export const CONSENT_REPLICA_FIELDS = ['purpose', 'granted', 'version', 'asOf'] as const;

export const CONSENT_ERROR_CODES = {
  INPUT_INVALID: 'CONSENT_INPUT_INVALID',
  ROW_MALFORMED: 'CONSENT_ROW_MALFORMED',
  SOURCE_UNAVAILABLE: 'CONSENT_SOURCE_UNAVAILABLE',
  ANSWER_MALFORMED: 'CONSENT_ANSWER_MALFORMED',
  TIMEOUT: 'CONSENT_PORT_TIMEOUT',
  PORT_UNAVAILABLE: 'CONSENT_PORT_UNAVAILABLE',
} as const;
export type ConsentErrorCode = (typeof CONSENT_ERROR_CODES)[keyof typeof CONSENT_ERROR_CODES];

const FIXED: Record<ConsentErrorCode, { status: number; message: string }> = {
  CONSENT_INPUT_INVALID: { status: 400, message: 'Consent read input is not valid' },
  CONSENT_ROW_MALFORMED: { status: 502, message: 'Consent source returned a row that is not valid' },
  CONSENT_SOURCE_UNAVAILABLE: { status: 503, message: 'Consent source is unavailable' },
  CONSENT_ANSWER_MALFORMED: { status: 502, message: 'Consent answer is not valid' },
  CONSENT_PORT_TIMEOUT: { status: 504, message: 'Consent read timed out' },
  CONSENT_PORT_UNAVAILABLE: { status: 503, message: 'Consent port is unavailable' },
};

/** Typed error of the contract: status 4xx or 5xx other than 500, a fixed code and a fixed message. Never carries a value from the request or from a row. */
export class ConsentPortError extends ApiError {
  constructor(public readonly consentCode: ConsentErrorCode) {
    super(FIXED[consentCode].status, consentCode, FIXED[consentCode].message);
  }
}

export interface ConsentReadInput { sub: string; purpose: string }
/** The whole answer. `known: false` means the subject does not exist at the owner: then `granted` is false and `version` null. */
export interface EffectiveConsentAnswer { known: boolean; granted: boolean; version: string | null; asOf: string }
export interface ConsentReadPort { effectiveConsent(input: ConsentReadInput): Promise<EffectiveConsentAnswer> }

export interface ConsentRowInput { id: string; createdAt: Date | string | number; granted: boolean; version?: string | null }

/** What the owner supplies. Both reads are against the owner's own database; this contract never sees a Prisma client. */
export interface ConsentRowSource {
  subjectExists(sub: string): Promise<boolean>;
  listRows(sub: string, purpose: string): Promise<readonly ConsentRowInput[]>;
}

const PURPOSE_SHAPE = /^[A-Z][A-Z0-9_]{1,63}$/; // the owner service validates the purpose against its own list (`ALL_CONSENT_PURPOSES`); an unlisted purpose has no rows and so denies
const MAX_SUB = 128;

export function isValidConsentInput(x: unknown): x is ConsentReadInput {
  if (!x || typeof x !== 'object') return false;
  try { // a throwing getter or Proxy trap is an invalid input, never an exception
    const o = x as Record<string, unknown>;
    const sub = o.sub, purpose = o.purpose;
    return typeof sub === 'string' && sub.length > 0 && sub.length <= MAX_SUB && typeof purpose === 'string' && PURPOSE_SHAPE.test(purpose);
  } catch { return false; }
}

function millis(v: unknown): number {
  const t = v instanceof Date ? v.getTime() : typeof v === 'string' ? Date.parse(v) : typeof v === 'number' ? v : NaN;
  if (!Number.isFinite(t)) throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
  return t;
}
function checkRow(r: ConsentRowInput): void {
  if (!r || typeof r !== 'object' || typeof r.id !== 'string' || r.id.length === 0 || typeof r.granted !== 'boolean') throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
  if (r.version !== undefined && r.version !== null && typeof r.version !== 'string') throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
  millis(r.createdAt);
}

/**
 * The owner's ordering, as a comparator: negative when `a` is the NEWER row (sorts first), positive when `b` is. Order is `createdAt` descending, then `id` descending.
 * Equal `createdAt` AND equal `id` is the same row: 0. Throws `ConsentPortError(CONSENT_ROW_MALFORMED)` for a row that cannot be ordered.
 */
export function compareConsentRows(a: ConsentRowInput, b: ConsentRowInput): number {
  checkRow(a); checkRow(b);
  const ta = millis(a.createdAt), tb = millis(b.createdAt);
  if (ta !== tb) return ta > tb ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id > b.id ? -1 : 1;
}

/** The effective row of a set: the first by `compareConsentRows`, independent of the input order. `null` for an empty set. */
export function latestConsentRow<T extends ConsentRowInput>(rows: readonly T[]): T | null {
  let best: T | null = null;
  for (const r of rows) { if (best === null || compareConsentRows(r, best) < 0) best = r; }
  return best;
}

/** Strict answer validator: exactly the contract fields, right types, and the unknown-subject shape. Throws `ConsentPortError(CONSENT_ANSWER_MALFORMED)`; returns a fresh object with only contract fields. */
export function parseEffectiveConsentAnswer(x: unknown): EffectiveConsentAnswer {
  const bad = () => new ConsentPortError(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw bad();
  const o = x as Record<string, unknown>;
  // Each field is read EXACTLY ONCE, into a local; every check and the returned object use only the locals. A getter or Proxy that answers differently on a second read (false during
  // validation, true at return) cannot turn a validated deny into an allow, and a throwing getter or trap is a malformed answer, never a raw exception (W739 N2).
  let keys: string[]; let known: unknown; let granted: unknown; let version: unknown; let asOf: unknown;
  try { keys = Object.keys(o); known = o.known; granted = o.granted; version = o.version; asOf = o.asOf; } catch { throw bad(); }
  if (keys.length !== CONSENT_ANSWER_FIELDS.length || !CONSENT_ANSWER_FIELDS.every((k) => keys.includes(k))) throw bad();
  if (typeof known !== 'boolean' || typeof granted !== 'boolean') throw bad();
  if (!(version === null || (typeof version === 'string' && version.length <= 64))) throw bad();
  if (typeof asOf !== 'string' || !Number.isFinite(Date.parse(asOf))) throw bad();
  if (!known && (granted || version !== null)) throw bad();
  return { known, granted, version: version as string | null, asOf };
}

/**
 * Owner-side read port over a row source. Unknown subject: `{ known: false, granted: false }` even if the source holds rows for it (orphan rows never grant). Known subject without a
 * row: `{ known: true, granted: false }`. Invalid input and source failures are `ConsentPortError`, never a bare `Error`.
 */
export function createConsentReadPort(source: ConsentRowSource, opts: { now?: () => Date } = {}): ConsentReadPort {
  const now = opts.now ?? (() => new Date());
  return {
    async effectiveConsent(input: ConsentReadInput): Promise<EffectiveConsentAnswer> {
      if (!isValidConsentInput(input)) throw new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID);
      let exists: boolean;
      let rows: readonly ConsentRowInput[];
      try {
        exists = await source.subjectExists(input.sub);
        rows = exists ? await source.listRows(input.sub, input.purpose) : [];
      } catch (e) {
        if (e instanceof ConsentPortError) throw e;
        throw new ConsentPortError(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE); // the cause is dropped on purpose: it may name a row or a value
      }
      const asOf = now().toISOString();
      if (exists !== true) return { known: false, granted: false, version: null, asOf };
      const last = latestConsentRow(rows);
      return { known: true, granted: last ? last.granted === true : false, version: last?.version ?? null, asOf };
    },
  };
}

export type ConsentDecisionReason = 'GRANTED' | 'NO_GRANT' | 'UNKNOWN_SUBJECT' | 'INVALID_INPUT' | 'TIMEOUT' | 'PORT_ERROR' | 'MALFORMED_ANSWER';
export interface ConsentDecision { allowed: boolean; reason: ConsentDecisionReason; version: string | null; code: ConsentErrorCode | null }

const deny = (reason: ConsentDecisionReason, code: ConsentErrorCode | null): ConsentDecision => ({ allowed: false, reason, version: null, code });

/**
 * Consumer step. NEVER throws (including for a throwing or revoked `opts`, which is a deny `INVALID_INPUT`, and for an answer whose getters answer differently on a second read, which cannot change the decision: each answer field is read once) and never allows by default: `allowed` is true only for a valid answer that is `known` and `granted`. Everything else, including a port that throws an
 * untyped error or hangs past `timeoutMs` (default `CONSENT_PORT.timeoutMs`), is a deny with a reason and a fixed code.
 */
export async function decideConsentFailClosed(port: ConsentReadPort, input: ConsentReadInput, opts: { timeoutMs?: number } | null = {}): Promise<ConsentDecision> {
  if (!isValidConsentInput(input)) return deny('INVALID_INPUT', CONSENT_ERROR_CODES.INPUT_INVALID);
  let sub: string, purpose: string;
  try { sub = input.sub; purpose = input.purpose; } catch { return deny('INVALID_INPUT', CONSENT_ERROR_CODES.INPUT_INVALID); } // a getter may answer differently on a second read
  if (!isValidConsentInput({ sub, purpose })) return deny('INVALID_INPUT', CONSENT_ERROR_CODES.INPUT_INVALID);
  let timeoutMs: number;
  try { timeoutMs = opts?.timeoutMs ?? CONSENT_PORT.timeoutMs; } catch { return deny('INVALID_INPUT', CONSENT_ERROR_CODES.INPUT_INVALID); } // a throwing getter, a throwing Proxy or a revoked Proxy as options is an invalid call: deny, never throw (W739 N1)
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timedOut = Symbol('timeout');
  try {
    const call = Promise.resolve().then(() => port.effectiveConsent({ sub, purpose }));
    call.catch(() => undefined); // a late rejection after the timeout must not become an unhandled rejection
    const guard = new Promise<typeof timedOut>((resolve) => { timer = setTimeout(() => resolve(timedOut), timeoutMs); });
    const got = await Promise.race([call, guard]);
    if (got === timedOut) return deny('TIMEOUT', CONSENT_ERROR_CODES.TIMEOUT);
    let answer: EffectiveConsentAnswer;
    try { answer = parseEffectiveConsentAnswer(got); } catch { return deny('MALFORMED_ANSWER', CONSENT_ERROR_CODES.ANSWER_MALFORMED); }
    if (!answer.known) return deny('UNKNOWN_SUBJECT', null);
    return answer.granted ? { allowed: true, reason: 'GRANTED', version: answer.version, code: null } : { allowed: false, reason: 'NO_GRANT', version: answer.version, code: null };
  } catch (e) {
    return deny('PORT_ERROR', e instanceof ConsentPortError ? e.consentCode : CONSENT_ERROR_CODES.PORT_UNAVAILABLE);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
