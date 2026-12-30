/**
 * Consent change-feed read contract (Q-706). Leaf module: no Prisma, no Nest module, no clock or network read at import.
 *
 * What it is: the additive owner op `patient-identity.consentChanges`, a bounded, watermark-paged feed of appended consent
 * decisions. `ConsentRecord` is append-only, so every row is a change; rows are ordered by `(createdAt ASC, id ASC)` — the same
 * `(createdAt, id)` rule `consent-port.ts` uses, in feed direction, with `id` (code-unit order, matching the owner database's
 * lower-case ASCII ids) breaking equal `createdAt` ties. A cursor is the `{ createdAt, id }` of the last row already consumed;
 * the next page holds ONLY rows strictly after it: `createdAt > cursor.createdAt OR (createdAt = cursor.createdAt AND id > cursor.id)`.
 * No row is duplicated or skipped at a tie boundary.
 *
 * Bounded, never an unbounded cross-subject scan: `limit` is 1..200 (default 100) and the owner reads at most `limit + 1` rows to
 * compute `hasMore`. There is no caller-supplied filter/`where` and no open-ended `since` window; one call returns at most 200 rows.
 *
 * Fail closed: invalid input / cursor / limit → `CONSENT_INPUT_INVALID` (400) before any source read; source failure →
 * `CONSENT_SOURCE_UNAVAILABLE` (503); malformed row, non-array rows, duplicate or out-of-order page, or a page longer than
 * `limit + 1` → `CONSENT_ROW_MALFORMED` (502), never a partial page. Errors carry a fixed code and message only: never a subject,
 * purpose, row or cause. This module logs nothing.
 *
 * Q-706 does NOT enable the automation `CONSENT_CHANGED` trigger: the Marketplace consumer adapter is additive and the trigger
 * stays paused (`AutomationTriggersService` `CONSENT_CHANGED` keeps returning `[]`) until a separate reviewed PR lifts the pause.
 */
import { CONSENT_ERROR_CODES, ConsentPortError } from './consent-port';

/** Registration of the additive read op on the existing `patient-identity` port. */
export const CONSENT_CHANGES_PORT = { port: 'patient-identity', op: 'consentChanges', mutating: false, timeoutMs: 3000 } as const;

export const CONSENT_CHANGES_MAX_LIMIT = 200;
export const CONSENT_CHANGES_DEFAULT_LIMIT = 100;
/** The only fields a feed answer row may carry (no source, ipHash, evidence, channel, subRef or any free text). */
export const CONSENT_CHANGE_ROW_FIELDS = ['id', 'sub', 'purpose', 'granted', 'version', 'at'] as const;
/** The only fields the whole answer may carry. */
export const CONSENT_CHANGES_ANSWER_FIELDS = ['items', 'nextCursor', 'hasMore'] as const;

const PURPOSE_SHAPE = /^[A-Z][A-Z0-9_]{1,63}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const ID_SHAPE = /^[^\s\u0000-\u001f]{1,128}$/;
const MAX_SUB = 128;
const MAX_VERSION = 64;

/** `{ createdAt, id }` of the last row already consumed; `createdAt` is a canonical ISO UTC timestamp. */
export interface ConsentChangesCursor { createdAt: string; id: string }
/** Closed input: only `cursor` and `limit`; both optional (`{}` starts at the beginning with the default limit). */
export interface ConsentChangesInput { cursor?: ConsentChangesCursor | null; limit?: number }
/** One feed row: the consent change and nothing else. `at` is the row's `createdAt` as canonical ISO UTC. */
export interface ConsentChangeRow { id: string; sub: string; purpose: string; granted: boolean; version: string | null; at: string }
export interface ConsentChangesAnswer { items: ConsentChangeRow[]; nextCursor: ConsentChangesCursor | null; hasMore: boolean }

/** What the owner supplies: a narrow `ConsentRecord` row (`createdAt` is the database timestamp). */
export interface ConsentChangeRowInput { id: string; sub: string; purpose: string; granted: boolean; version?: string | null; createdAt: Date | string | number }
/** What the pure port asks the owner source for: one bounded page after `after` (the source must return at most `limit + 1` rows). */
export interface ConsentChangePage { after: { createdAt: Date; id: string } | null; limit: number }
export interface ConsentChangeSource { listChanges(page: ConsentChangePage): Promise<readonly ConsentChangeRowInput[]> }
export interface ConsentChangeFeedReadPort { consentChanges(input: ConsentChangesInput): Promise<ConsentChangesAnswer> }
/** Normalised closed input: `after` is a Date (or null), `limit` is 1..200. */
export interface ParsedConsentChangesInput { cursor: { createdAt: Date; id: string } | null; limit: number }

const misconfigured = () => new ConsentPortError(CONSENT_ERROR_CODES.INPUT_INVALID);

function canonicalIso(v: unknown): string | null {
  if (typeof v !== 'string' || !ISO_UTC.test(v)) return null;
  const t = Date.parse(v);
  if (!Number.isFinite(t) || new Date(t).toISOString() !== v) return null;
  return v;
}

const isId = (v: unknown): v is string => typeof v === 'string' && ID_SHAPE.test(v);
const isSub = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0 && v.length <= MAX_SUB;

/**
 * Closed input validator: reads every field ONCE into a local, accepts only `cursor` and `limit`, a cursor with exactly
 * `{ createdAt, id }` (canonical ISO UTC, no whitespace/control in the id, at most 128 chars) and an integer limit 1..200.
 * Anything else, including a throwing getter or Proxy trap, is `CONSENT_INPUT_INVALID`; never a raw exception.
 */
export function parseConsentChangesInput(x: unknown): ParsedConsentChangesInput {
  const bad = misconfigured;
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw bad();
  const o = x as Record<string, unknown>;
  let keys: string[]; let cursorRaw: unknown; let limitRaw: unknown;
  try { keys = Object.keys(o); cursorRaw = o.cursor; limitRaw = o.limit; } catch { throw bad(); }
  if (!keys.every((k) => k === 'cursor' || k === 'limit')) throw bad();
  let cursor: { createdAt: Date; id: string } | null = null;
  if (cursorRaw !== undefined && cursorRaw !== null) {
    if (typeof cursorRaw !== 'object' || Array.isArray(cursorRaw)) throw bad();
    const c = cursorRaw as Record<string, unknown>;
    let ck: string[]; let createdAt: unknown; let id: unknown;
    try { ck = Object.keys(c); createdAt = c.createdAt; id = c.id; } catch { throw bad(); }
    if (ck.length !== 2 || !ck.includes('createdAt') || !ck.includes('id')) throw bad();
    const iso = canonicalIso(createdAt);
    if (iso === null || !isId(id)) throw bad();
    cursor = { createdAt: new Date(iso), id };
  }
  let limit = CONSENT_CHANGES_DEFAULT_LIMIT;
  if (limitRaw !== undefined) {
    if (typeof limitRaw !== 'number' || !Number.isInteger(limitRaw) || limitRaw < 1 || limitRaw > CONSENT_CHANGES_MAX_LIMIT) throw bad();
    limit = limitRaw;
  }
  return { cursor, limit };
}

export function isValidConsentChangesInput(x: unknown): x is ConsentChangesInput {
  try { parseConsentChangesInput(x); return true; } catch { return false; }
}

function sourceRow(r: unknown): { at: string; id: string; row: ConsentChangeRow } {
  const bad = () => new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw bad();
  let id: unknown; let sub: unknown; let purpose: unknown; let granted: unknown; let version: unknown; let createdAt: unknown;
  try {
    const o = r as Record<string, unknown>;
    id = o.id; sub = o.sub; purpose = o.purpose; granted = o.granted; version = o.version; createdAt = o.createdAt;
  } catch { throw bad(); }
  if (!isId(id) || !isSub(sub) || typeof purpose !== 'string' || !PURPOSE_SHAPE.test(purpose) || typeof granted !== 'boolean') throw bad();
  if (!(version === undefined || version === null || (typeof version === 'string' && version.length <= MAX_VERSION))) throw bad();
  const t = createdAt instanceof Date ? createdAt.getTime() : typeof createdAt === 'string' ? Date.parse(createdAt) : typeof createdAt === 'number' ? createdAt : NaN;
  if (!Number.isFinite(t)) throw bad();
  const at = new Date(t).toISOString();
  return { at, id, row: { id, sub, purpose, granted, version: version === undefined ? null : (version as string | null), at } };
}

/** Ascending `(createdAt, id)` order; `id` compares in UTF-16 code units (same order as the owner's lower-case ASCII ids). */
function compareFeedKeys(a: { at: string; id: string }, b: { at: string; id: string }): number {
  const ta = Date.parse(a.at), tb = Date.parse(b.at);
  if (ta !== tb) return ta < tb ? -1 : 1;
  if (a.id === b.id) return 0;
  return a.id < b.id ? -1 : 1;
}

/**
 * Owner-side change-feed read port over a bounded row source. One call = exactly one `source.listChanges` read; nothing is cached
 * between calls. The source must return rows already ordered by `(createdAt ASC, id ASC)` — the port verifies strict order and fails
 * closed (`ROW_MALFORMED`) rather than sorting an untrusted page. Source failures become `SOURCE_UNAVAILABLE` (a typed error is
 * rethrown as is); invalid input refuses before any read.
 */
export function createConsentChangeFeedReadPort(source: ConsentChangeSource): ConsentChangeFeedReadPort {
  if (!source || typeof source.listChanges !== 'function') throw new TypeError('consent change source is required');
  return {
    async consentChanges(input: ConsentChangesInput): Promise<ConsentChangesAnswer> {
      const parsed = parseConsentChangesInput(input);
      let rows: unknown;
      try { rows = await source.listChanges({ after: parsed.cursor, limit: parsed.limit }); } catch (e) {
        if (e instanceof ConsentPortError) throw e;
        throw new ConsentPortError(CONSENT_ERROR_CODES.SOURCE_UNAVAILABLE);
      }
      if (!Array.isArray(rows)) throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
      if (rows.length > parsed.limit + 1) throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
      const checked: Array<{ at: string; id: string; row: ConsentChangeRow }> = [];
      for (const raw of rows) {
        const c = sourceRow(raw);
        if (checked.length) {
          const prev = checked[checked.length - 1]!;
          if (compareFeedKeys({ at: prev.at, id: prev.id }, { at: c.at, id: c.id }) >= 0) throw new ConsentPortError(CONSENT_ERROR_CODES.ROW_MALFORMED);
        }
        checked.push(c);
      }
      const hasMore = checked.length > parsed.limit;
      const page = checked.slice(0, parsed.limit);
      const items = page.map((c) => c.row);
      const last = page[page.length - 1];
      return { items, nextCursor: last ? { createdAt: last.at, id: last.id } : null, hasMore };
    },
  };
}

/**
 * Strict answer validator: exactly `{ items, nextCursor, hasMore }`; every item exactly `{ id, sub, purpose, granted, version, at }`
 * with a canonical ISO UTC `at`; items strictly ascending by `(at, id)` (no duplicate); at most 200 items; empty page ⇒
 * `nextCursor: null` and `hasMore: false`; non-empty page ⇒ `nextCursor` is exactly the last item's `{ createdAt, id }`. Each field
 * is read ONCE into a local inside try/catch (getter/Proxy safe). Returns a fresh object; never echoes a value in an error.
 */
export function parseConsentChangesAnswer(x: unknown): ConsentChangesAnswer {
  const bad = () => new ConsentPortError(CONSENT_ERROR_CODES.ANSWER_MALFORMED);
  if (!x || typeof x !== 'object' || Array.isArray(x)) throw bad();
  const o = x as Record<string, unknown>;
  let keys: string[]; let itemsRaw: unknown; let nextCursorRaw: unknown; let hasMore: unknown;
  try { keys = Object.keys(o); itemsRaw = o.items; nextCursorRaw = o.nextCursor; hasMore = o.hasMore; } catch { throw bad(); }
  if (keys.length !== CONSENT_CHANGES_ANSWER_FIELDS.length || !CONSENT_CHANGES_ANSWER_FIELDS.every((k) => keys.includes(k))) throw bad();
  if (typeof hasMore !== 'boolean') throw bad();
  if (!Array.isArray(itemsRaw) || itemsRaw.length > CONSENT_CHANGES_MAX_LIMIT) throw bad();
  const items: ConsentChangeRow[] = [];
  let prev: { at: string; id: string } | null = null;
  for (const raw of itemsRaw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw bad();
    const r = raw as Record<string, unknown>;
    let rk: string[]; let id: unknown; let sub: unknown; let purpose: unknown; let granted: unknown; let version: unknown; let at: unknown;
    try { rk = Object.keys(r); id = r.id; sub = r.sub; purpose = r.purpose; granted = r.granted; version = r.version; at = r.at; } catch { throw bad(); }
    if (rk.length !== CONSENT_CHANGE_ROW_FIELDS.length || !CONSENT_CHANGE_ROW_FIELDS.every((k) => rk.includes(k))) throw bad();
    const iso = canonicalIso(at);
    if (iso === null || !isId(id) || !isSub(sub) || typeof purpose !== 'string' || !PURPOSE_SHAPE.test(purpose) || typeof granted !== 'boolean') throw bad();
    if (!(version === null || (typeof version === 'string' && version.length <= MAX_VERSION))) throw bad();
    const key = { at: iso, id };
    if (prev && compareFeedKeys(prev, key) >= 0) throw bad();
    prev = key;
    items.push({ id, sub, purpose, granted, version: version as string | null, at: iso });
  }
  let nextCursor: ConsentChangesCursor | null;
  if (nextCursorRaw === null) nextCursor = null;
  else {
    if (typeof nextCursorRaw !== 'object' || Array.isArray(nextCursorRaw)) throw bad();
    const c = nextCursorRaw as Record<string, unknown>;
    let ck: string[]; let createdAt: unknown; let id: unknown;
    try { ck = Object.keys(c); createdAt = c.createdAt; id = c.id; } catch { throw bad(); }
    if (ck.length !== 2 || !ck.includes('createdAt') || !ck.includes('id')) throw bad();
    const iso = canonicalIso(createdAt);
    if (iso === null || !isId(id)) throw bad();
    nextCursor = { createdAt: iso, id };
  }
  if (items.length === 0) {
    if (nextCursor !== null || hasMore) throw bad();
  } else {
    const last = items[items.length - 1]!;
    if (!nextCursor || nextCursor.createdAt !== last.at || nextCursor.id !== last.id) throw bad();
  }
  return { items, nextCursor, hasMore };
}
