/**
 * Tri-state consent read contract (Q-693 Option B). Leaf module: no Prisma, no Nest module, no clock or network read at import.
 *
 * Sibling of `consent-port.ts` (`effectiveConsent`), reusing its input/row types, row ordering (`latestConsentRow`), `ConsentRowSource` and
 * `ConsentPortError` / `CONSENT_ERROR_CODES` — nothing forked. Answers `{ state, version, asOf }` with `state` in `NO_ROW | NO_GRANT | GRANTED`:
 * unknown subject -> `NO_GRANT` (fail closed, never `NO_ROW` for a non-existent subject); known subject with zero rows for the purpose -> `NO_ROW`;
 * otherwise the latest row by `(createdAt desc, id desc)` decides `GRANTED` (`granted === true`) or `NO_GRANT` (`granted === false`).
 * Errors carry a fixed code and message only: never subject, purpose, row or cause.
 */
import {
  CONSENT_ERROR_CODES, ConsentPortError, isValidConsentInput, latestConsentRow,
  type ConsentReadInput, type ConsentRowInput, type ConsentRowSource,
} from './consent-port';

/** Registration of the additive read op on the existing `patient-identity` port. */
export const CONSENT_TRISTATE_PORT = { port: 'patient-identity', op: 'consentState', mutating: false, timeoutMs: 3000 } as const;

export const CONSENT_TRI_STATE_VALUES = ['NO_ROW', 'NO_GRANT', 'GRANTED'] as const;
export type ConsentTriState = (typeof CONSENT_TRI_STATE_VALUES)[number];

/** `NO_ROW` (known subject, zero rows for the purpose) always carries `version: null`; `NO_GRANT` covers explicit withdrawal and unknown subject (version null). */
export interface ConsentTriStateAnswer { state: ConsentTriState; version: string | null; asOf: string }
export interface ConsentTriStateReadPort { consentState(input: ConsentReadInput): Promise<ConsentTriStateAnswer> }

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Strict answer validator: exactly `{ state, version, asOf }`, a known tri-state `state`, a canonical finite ISO UTC `asOf`, `version` null or a string of at most
 * 64 chars, and `NO_ROW` implying `version === null`. Every property is read ONCE into a local inside try/catch (getter/Proxy/revoked-Proxy safe). Throws
 * `ConsentPortError(CONSENT_ANSWER_MALFORMED)` (502); returns a fresh object with only the three fields.
 */
export function parseConsentTriStateAnswer(x: unknown): ConsentTriStateAnswer {
  const bad = () => new ConsentPortError(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
  if (!x || typeof x !== 'object') throw bad();
  const o = x as Record<string, unknown>;
  let keys: string[]; let state: unknown; let version: unknown; let asOf: unknown; let isArr: boolean;
  try { keys = Object.keys(o); isArr = Array.isArray(o); state = o.state; version = o.version; asOf = o.asOf; } catch { throw bad(); }
  if (isArr || keys.length !== 3 || !keys.includes('state') || !keys.includes('version') || !keys.includes('asOf')) throw bad();
  if (typeof state !== 'string' || !(CONSENT_TRI_STATE_VALUES as readonly string[]).includes(state)) throw bad();
  if (!(version === null || (typeof version === 'string' && version.length <= 64))) throw bad();
  if (typeof asOf !== 'string' || !ISO_UTC.test(asOf) || !Number.isFinite(Date.parse(asOf)) || new Date(asOf).toISOString() !== asOf) throw bad();
  if (state === 'NO_ROW' && version !== null) throw bad();
  return { state: state as ConsentTriState, version, asOf };
}

function checkTriRows(rows: readonly ConsentRowInput[]): void {
  try {
    if (!Array.isArray(rows)) throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
    // Validate EVERY row explicitly before latestConsentRow: latestConsentRow's `best === null` short-circuit never calls compareConsentRows for a single row.
    for (const r of rows) {
      if (!r || typeof r !== 'object' || Array.isArray(r)) throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
      const id = r.id, granted = r.granted, version = r.version, createdAt = r.createdAt;
      if (typeof id !== 'string' || id.length === 0 || typeof granted !== 'boolean') throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
      if (version !== undefined && version !== null && typeof version !== 'string') throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
      const t = createdAt instanceof Date ? createdAt.getTime() : typeof createdAt === 'string' ? Date.parse(createdAt) : typeof createdAt === 'number' ? createdAt : NaN;
      if (!Number.isFinite(t)) throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
    }
  } catch (e) {
    if (e instanceof ConsentPortError) throw e;
    throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
  }
}

/**
 * Owner-side tri-state read port over the same row source as `createConsentReadPort`. Invalid input -> `INPUT_INVALID` (400) before any source call; source throw ->
 * `SOURCE_UNAVAILABLE` (503, cause dropped); non-array or malformed rows -> `ROW_MALFORMED` (502). Unknown subject -> `NO_GRANT` (version null) without calling
 * `listRows` (orphan rows never grant and a non-existent subject never answers `NO_ROW`). Known subject with zero rows -> `NO_ROW`; otherwise `latestConsentRow`
 * (`createdAt desc, id desc`) decides `GRANTED` or `NO_GRANT` with `row.version ?? null`. Timeout is owned by the transport (`timeoutMs` 3000) / consumer race, matching
 * `createConsentReadPort`. Consumers validate remote answers with `parseConsentTriStateAnswer` and treat only `GRANTED` as an allow.
 */
export function createConsentTriStateReadPort(source: ConsentRowSource, opts: { now?: () => Date } = {}): ConsentTriStateReadPort {
  const now = opts.now ?? (() => new Date());
  return {
    async consentState(input: ConsentReadInput): Promise<ConsentTriStateAnswer> {
      if (!isValidConsentInput(input)) throw new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID);
      let sub: string, purpose: string;
      try { sub = input.sub; purpose = input.purpose; } catch { throw new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID); }
      let exists: boolean;
      let rows: readonly ConsentRowInput[];
      try {
        exists = await source.subjectExists(sub);
        rows = exists ? await source.listRows(sub, purpose) : [];
      } catch (e) {
        if (e instanceof ConsentPortError) throw e;
        throw new ConsentPortError(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
      }
      const asOf = now().toISOString();
      if (exists !== true) return { state: 'NO_GRANT', version: null, asOf };
      checkTriRows(rows);
      const last = latestConsentRow(rows);
      if (!last) return { state: 'NO_ROW', version: null, asOf };
      return { state: last.granted === true ? 'GRANTED' : 'NO_GRANT', version: last.version ?? null, asOf };
    },
  };
}
