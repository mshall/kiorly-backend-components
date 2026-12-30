/**
 * Tri-state consent read contract (Q-693 Option A parity + `withdrawnAt` cutoff for NO_GRANT). Leaf module: no Prisma, no Nest module, no clock or network read at import.
 *
 * Sibling of `consent-port.ts` (`effectiveConsent`), reusing its input/row types, row ordering (`latestConsentRow`), `ConsentRowSource` and
 * `ConsentPortError` / `CONSENT_ERROR_CODES` — nothing forked. Owner answers `{ state, version, asOf, withdrawnAt }` with `state` in `NO_ROW | NO_GRANT | GRANTED`.
 * `withdrawnAt` is the `createdAt` of the latest `granted: false` withdrawal row (`createdAt desc, id desc`) in canonical ISO UTC — ONLY `NO_GRANT` carries it
 * (`GRANTED` and `NO_ROW` carry `withdrawnAt: null`, never a cutoff). For `NO_GRANT` it is never `asOf` read clock time, so a consumer keeps dropping only touches
 * `occurredAt <= withdrawnAt` and keeping post-withdrawal touches (IR option 1 cutoff parity, coordinator ORDER `20261230T0050Z`).
 * `NO_ROW` = zero `ConsentRecord` rows for `(sub, purpose)` — NOT gated on `PatientProfile` (orphan rows follow the latest row's `granted`).
 * Failures, timeouts, malformed answers and invalid input NEVER produce `NO_ROW` or a cutoff. Errors carry a fixed code and message only: never subject, purpose, row or cause.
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
 * `NO_ROW` (zero rows for `(sub, purpose)` for any subject, `PatientProfile` or not) always carries `version: null` and `withdrawnAt: null`.
 * `NO_GRANT` is ONLY explicit withdrawal (latest row `granted: false`, `version: row.version ?? null`) and carries `withdrawnAt` = that withdrawal row's `createdAt`
 * in canonical ISO UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`, never the `asOf` read clock). `GRANTED` carries no cutoff (`withdrawnAt: null` on owner port and parser).
 */
export interface ConsentTriStateAnswer { state: ConsentTriState; version: string | null; asOf: string; withdrawnAt: string | null }
export interface ConsentTriStateReadPort { consentState(input: ConsentReadInput): Promise<ConsentTriStateAnswer> }

const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

/**
 * Strict answer validator accepting EITHER exact 3 keys `{ state, version, asOf }` OR exact 4 keys `{ state, version, asOf, withdrawnAt }` (arrays and every other key
 * set rejected). `state` must be in `CONSENT_TRI_STATE_VALUES`, `version` null or a string <= 64 chars, `asOf` canonical ISO UTC (`YYYY-MM-DDTHH:mm:ss.sssZ`). Cross-field
 * invariants (all fail closed with `CONSENT_ANSWER_MALFORMED` 502):
 * - `NO_ROW` requires `version === null` and `withdrawnAt` null/absent (non-null `withdrawnAt` rejected).
 * - `NO_GRANT` requires a non-null canonical ISO `withdrawnAt` — 3-key `NO_GRANT` and `withdrawnAt: null` are rejected (timestamp-less withdrawal is unsafe to apply;
 *   fail closed so a consumer never guesses a cutoff; safe because `consentState` `0.99.0` had no shipped consumer and only MP PR #731 pins `0.100.0` in lockstep).
 * - `GRANTED` requires `withdrawnAt` null/absent — non-null `withdrawnAt` on `GRANTED` is rejected as malformed too (`GRANTED` carries no cutoff).
 * `withdrawnAt` null/absent on 4-key `NO_ROW` or `GRANTED` must be literal null in 4-key input and is set to local null for 3-key input.
 * Every property (`Object.keys` and all 4 field names) is read ONCE into a local inside try/catch (getter/Proxy/revoked-Proxy safe -> typed 502, never raw Error).
 * Returns a fresh normalized 4-key object `{ state, version, asOf, withdrawnAt }` (3-key inputs normalize `withdrawnAt: null`).
 */
export function parseConsentTriStateAnswer(x: unknown): ConsentTriStateAnswer {
  const bad = () => new ConsentPortError(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
  if (!x || typeof x !== 'object') throw bad();
  const o = x as Record<string, unknown>;
  let keys: string[]; let state: unknown; let version: unknown; let asOf: unknown; let rawWithdrawnAt: unknown; let isArr: boolean;
  try { keys = Object.keys(o); isArr = Array.isArray(o); state = o.state; version = o.version; asOf = o.asOf; rawWithdrawnAt = o.withdrawnAt; } catch { throw bad(); }
  if (isArr || (keys.length !== 3 && keys.length !== 4)) throw bad();
  if (!keys.includes('state') || !keys.includes('version') || !keys.includes('asOf')) throw bad();
  const hasWithdrawnAt = keys.length === 4;
  if (hasWithdrawnAt && !keys.includes('withdrawnAt')) throw bad();
  if (typeof state !== 'string' || !(CONSENT_TRI_STATE_VALUES as readonly string[]).includes(state)) throw bad();
  if (!(version === null || (typeof version === 'string' && version.length <= 64))) throw bad();
  if (typeof asOf !== 'string' || !ISO_UTC.test(asOf) || !Number.isFinite(Date.parse(asOf)) || new Date(asOf).toISOString() !== asOf) throw bad();
  const withdrawnAt: unknown = hasWithdrawnAt ? rawWithdrawnAt : null;
  if (withdrawnAt !== null && (typeof withdrawnAt !== 'string' || !ISO_UTC.test(withdrawnAt) || !Number.isFinite(Date.parse(withdrawnAt)) || new Date(withdrawnAt).toISOString() !== withdrawnAt)) throw bad();
  if (state === 'NO_ROW' && (version !== null || withdrawnAt !== null)) throw bad();
  if (state === 'NO_GRANT' && withdrawnAt === null) throw bad();
  if (state === 'GRANTED' && withdrawnAt !== null) throw bad();
  return { state: state as ConsentTriState, version, asOf, withdrawnAt: withdrawnAt as string | null };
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
 * through); non-array or malformed rows -> `ROW_MALFORMED` (502). Zero rows -> `NO_ROW` (version null, `withdrawnAt: null`) for ANY subject. Non-empty rows -> `latestConsentRow`
 * (`createdAt desc, id desc`) decides `GRANTED` (`granted === true`, `version: last.version ?? null`, `withdrawnAt: null` — no cutoff on GRANTED) or `NO_GRANT` (explicit
 * withdrawal, `granted === false`, `version: last.version ?? null`, `withdrawnAt` = that withdrawal row's `createdAt` in canonical ISO UTC, never `asOf`) — orphan rows for a
 * `sub` without `PatientProfile` follow this exact rule, matching pre-PR direct `ConsentRecord` `findFirst` lookup. Failures, timeouts, malformed answers and invalid input never
 * return `NO_ROW` or a cutoff. Timeout is owned by the transport (`timeoutMs` 3000) / consumer race, matching `createConsentReadPort`. Consumers validate remote answers with
 * `parseConsentTriStateAnswer` and treat only `GRANTED` as an allow.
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
      if (rows.length === 0) return { state: 'NO_ROW', version: null, asOf, withdrawnAt: null };
      const last = latestConsentRow(rows);
      if (!last) return { state: 'NO_ROW', version: null, asOf, withdrawnAt: null };
      if (last.granted === true) return { state: 'GRANTED', version: last.version ?? null, asOf, withdrawnAt: null };
      const withdrawnMs = last.createdAt instanceof Date ? last.createdAt.getTime() : new Date(last.createdAt).getTime();
      return { state: 'NO_GRANT', version: last.version ?? null, asOf, withdrawnAt: new Date(withdrawnMs).toISOString() };
    },
  };
}
