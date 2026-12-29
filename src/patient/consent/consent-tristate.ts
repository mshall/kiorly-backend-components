/**
 * Tri-state consent read contract (Q-693 Option A parity; `NO_ROW` parity follow-up to 0.98.0). Leaf module: no Prisma, no Nest module, no clock or network read at import.
 *
 * Sibling of `consent-port.ts` (`effectiveConsent`), reusing its input/row types, row ordering (`latestConsentRow`), `ConsentRowSource` and
 * `ConsentPortError` / `CONSENT_ERROR_CODES` — nothing forked. Answers `{ state, version, asOf, rowCreatedAt }` with `state` in `NO_ROW | NO_GRANT | GRANTED`.
 * `rowCreatedAt` (added in 0.100.0 for IR option 1 cutoff parity) is the selected latest row's `createdAt` in canonical ISO UTC — for `NO_GRANT` the explicit withdrawal
 * row timestamp (never `asOf` read clock), so a consumer can keep dropping only touches `occurredAt <= withdrawal.createdAt` and keep post-withdrawal touches.
 * `NO_ROW` = zero `ConsentRecord` rows for `(sub, purpose)` — NOT gated on `PatientProfile` (a subject without a profile and with zero rows is `NO_ROW`,
 * and orphan rows for a `sub` without `PatientProfile` follow the latest row's `granted`, matching pre-PR direct `ConsentRecord` lookup).
 * Otherwise the latest row by `(createdAt desc, id desc)` decides `GRANTED` (`granted === true`) or `NO_GRANT` (`granted === false`, explicit withdrawal only).
 * Failures, timeouts, malformed answers and invalid input NEVER produce `NO_ROW`. Errors carry a fixed code and message only: never subject, purpose, row or cause.
 */
import {
  CONSENT_ERROR_CODES, ConsentPortError, isValidConsentInput, latestConsentRow,
  type ConsentReadInput, type ConsentRowInput, type ConsentRowSource,
} from './consent-port';

/** Registration of the additive read op on the existing `patient-identity` port. */
export const CONSENT_TRISTATE_PORT = { port: 'patient-identity', op: 'consentState', mutating: false, timeoutMs: 3000 } as const;

export const CONSENT_TRI_STATE_VALUES = ['NO_ROW', 'NO_GRANT', 'GRANTED'] as const;
export type ConsentTriState = (typeof CONSENT_TRI_STATE_VALUES)[number];

/**
 * `NO_ROW` (zero rows for `(sub, purpose)` for any subject, `PatientProfile` or not) always carries `version: null` and `rowCreatedAt: null`.
 * `NO_GRANT` is ONLY explicit withdrawal (latest row `granted: false`, `version: row.version ?? null`) and carries `rowCreatedAt` = that withdrawal row's `createdAt`
 * in canonical ISO UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`, never the `asOf` read clock). `GRANTED` carries the selected row's `rowCreatedAt` ISO from the owner port
 * (`parseConsentTriStateAnswer` also accepts `rowCreatedAt: null` or 3-key `GRANTED` and normalizes to `rowCreatedAt: null`).
 */
export interface ConsentTriStateAnswer { state: ConsentTriState; version: string | null; asOf: string; rowCreatedAt: string | null }
export interface ConsentTriStateReadPort { consentState(input: ConsentReadInput): Promise<ConsentTriStateAnswer> }

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Strict answer validator accepting EITHER exact 3 keys `{ state, version, asOf }` OR exact 4 keys `{ state, version, asOf, rowCreatedAt }` (arrays and every other key
 * set rejected). `state` must be in `CONSENT_TRI_STATE_VALUES`, `version` null or a string <= 64 chars, `asOf` canonical ISO UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`). Cross-field
 * invariants: `NO_ROW` requires `version === null` AND `rowCreatedAt === null` (non-null `rowCreatedAt` rejected); `NO_GRANT` requires a non-null canonical ISO
 * `rowCreatedAt` — a timestamp-less `NO_GRANT` (3-key input OR `rowCreatedAt: null`) is rejected as `ANSWER_MALFORMED` so a consumer fails closed rather than applying
 * a withdrawal without knowing its cutoff; `GRANTED` accepts `null` or a canonical ISO `rowCreatedAt`. Safe to reject timestamp-less `NO_GRANT` because `consentState`
 * `0.99.0` had no shipped consumer (only MP PR #731 which pins `0.100.0` in lockstep). Every property (`Object.keys` and all 4 field names) is read ONCE into a local
 * inside try/catch (3-key input sets local `rowCreatedAt = null`); throwing getters/Proxies/revoked Proxies throw `ConsentPortError(ANSWER_MALFORMED)` (502), never raw
 * Error. Returns a fresh normalized 4-key object `{ state, version, asOf, rowCreatedAt }` (3-key `NO_ROW`/`GRANTED` normalize `rowCreatedAt: null`).
 */
export function parseConsentTriStateAnswer(x: unknown): ConsentTriStateAnswer {
  const bad = () => new ConsentPortError(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
  if (!x || typeof x !== 'object') throw bad();
  const o = x as Record<string, unknown>;
  let keys: string[]; let state: unknown; let version: unknown; let asOf: unknown; let rawRowCreatedAt: unknown; let isArr: boolean;
  try { keys = Object.keys(o); isArr = Array.isArray(o); state = o.state; version = o.version; asOf = o.asOf; rawRowCreatedAt = o.rowCreatedAt; } catch { throw bad(); }
  if (isArr || (keys.length !== 3 && keys.length !== 4)) throw bad();
  if (!keys.includes('state') || !keys.includes('version') || !keys.includes('asOf')) throw bad();
  const hasRowCreatedAt = keys.length === 4;
  if (hasRowCreatedAt && !keys.includes('rowCreatedAt')) throw bad();
  if (typeof state !== 'string' || !(CONSENT_TRI_STATE_VALUES as readonly string[]).includes(state)) throw bad();
  if (!(version === null || (typeof version === 'string' && version.length <= 64))) throw bad();
  if (typeof asOf !== 'string' || !ISO_UTC.test(asOf) || !Number.isFinite(Date.parse(asOf)) || new Date(asOf).toISOString() !== asOf) throw bad();
  if (state === 'NO_ROW' && version !== null) throw bad();
  const rowCreatedAt: unknown = hasRowCreatedAt ? rawRowCreatedAt : null;
  if (rowCreatedAt !== null && (typeof rowCreatedAt !== 'string' || !ISO_UTC.test(rowCreatedAt) || !Number.isFinite(Date.parse(rowCreatedAt)) || new Date(rowCreatedAt).toISOString() !== rowCreatedAt)) throw bad();
  if (state === 'NO_ROW' && rowCreatedAt !== null) throw bad();
  if (state === 'NO_GRANT' && rowCreatedAt === null) throw bad();
  return { state: state as ConsentTriState, version, asOf, rowCreatedAt: rowCreatedAt as string | null };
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
 * Owner-side tri-state read port over a `listRows` row source (`Pick<ConsentRowSource, 'listRows'>` — a caller with only `listRows` satisfies it, and a full
 * `ConsentRowSource` remains structurally compatible). `subjectExists` is NEVER called and `PatientProfile` is never consulted: `listRows(sub, purpose)` is called ONCE.
 * Invalid input -> `INPUT_INVALID` (400) before any source call; `listRows` untyped throw/reject -> `SOURCE_UNAVAILABLE` (503, cause dropped; existing `ConsentPortError` passes
 * through); non-array or malformed rows -> `ROW_MALFORMED` (502). Zero rows -> `NO_ROW` (version null, `rowCreatedAt: null`) for ANY subject. Non-empty rows -> `latestConsentRow`
 * (`createdAt desc, id desc`) decides `GRANTED` (`granted === true`) or `NO_GRANT` (explicit withdrawal, `granted === false`) with `row.version ?? null` and `rowCreatedAt` = selected
 * row's `createdAt` in canonical ISO UTC (for `NO_GRANT` the withdrawal timestamp, never `asOf`) — orphan rows for a `sub` without `PatientProfile` follow this exact rule,
 * matching pre-PR direct `ConsentRecord` `findFirst` lookup. Failures, timeouts, malformed answers and invalid input never return `NO_ROW`. Timeout is owned by the transport
 * (`timeoutMs` 3000) / consumer race, matching `createConsentReadPort`. Consumers validate remote answers with `parseConsentTriStateAnswer` and treat only `GRANTED` as an allow.
 */
export function createConsentTriStateReadPort(source: Pick<ConsentRowSource, 'listRows'>, opts: { now?: () => Date } = {}): ConsentTriStateReadPort {
  const now = opts.now ?? (() => new Date());
  return {
    async consentState(input: ConsentReadInput): Promise<ConsentTriStateAnswer> {
      if (!isValidConsentInput(input)) throw new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID);
      let sub: string, purpose: string;
      try { sub = input.sub; purpose = input.purpose; } catch { throw new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID); }
      let rows: readonly ConsentRowInput[];
      try {
        rows = await source.listRows(sub, purpose);
      } catch (e) {
        if (e instanceof ConsentPortError) throw e;
        throw new ConsentPortError(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
      }
      const asOf = now().toISOString();
      checkTriRows(rows);
      if (rows.length === 0) return { state: 'NO_ROW', version: null, asOf, rowCreatedAt: null };
      const last = latestConsentRow(rows);
      if (!last) return { state: 'NO_ROW', version: null, asOf, rowCreatedAt: null };
      const rowMs = last.createdAt instanceof Date ? last.createdAt.getTime() : new Date(last.createdAt).getTime();
      return { state: last.granted === true ? 'GRANTED' : 'NO_GRANT', version: last.version ?? null, asOf, rowCreatedAt: new Date(rowMs).toISOString() };
    },
  };
}
