/**
 * AH-C2 P12-24: shared, pure plumbing for the publisher-side snapshot allow-lists of the two remaining `GrowthConfigVersion` kinds read by the owner
 * (`PAY_CONTROL_PLANE` and `MARKET_PROFILE`), next to the P12-22 counsel snapshot builder (`commissions/counsel-snapshot-builder.ts`).
 *
 * Nothing here reads, writes, defaults, words or reorders-by-meaning a configuration value. The helpers only decide HOW a value is copied (JSON-safe once, key order canonical,
 * depth bounded, deep-frozen) and HOW a date is validated; WHICH rows and keys may travel is decided per kind in `pay/orchestration/pay-control-plane-snapshot.ts` and
 * `market/market-profile-snapshot.ts`. Pure: no clock, no I/O, no logging, no database, no Nest import. The merged P12-22 counsel builder is deliberately left untouched.
 */

/** ISO-8601 date-time with an explicit offset (what `Date#toISOString` publishes); anything else is refused on read (closed). */
export const SNAPSHOT_ISO_8601 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]\d{2}:\d{2})$/;

/** Hard cap on the rows of one snapshot (the publisher fails the write above it; the reader refuses it). Same bound as the counsel snapshot. */
export const CONFIG_SNAPSHOT_MAX_ROWS = 20;

/** Deepest nesting of a `record` (objects and arrays; the record itself is depth 1). Real configuration documents are shallow; deeper is refused with `BAD_ROW`. */
export const CONFIG_SNAPSHOT_MAX_RECORD_DEPTH = 32;

/** The kind's typed error constructor; every helper failure goes through it so a malformed document can never surface as a raw TypeError. */
export type SnapshotFail = (code: string, detail?: string) => never;

export const isSnapshotObject = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** True when every own key of `o` is allow-listed (no unknown key). */
export const hasOnlySnapshotKeys = (o: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(o).every((k) => allowed.includes(k));

/** True when `o` carries exactly the allow-listed keys: no unknown key and none of the allow-listed keys missing. */
export const hasExactSnapshotKeys = (o: Record<string, unknown>, allowed: readonly string[]): boolean => {
  const keys = Object.keys(o);
  return keys.length === allowed.length && allowed.every((k) => Object.prototype.hasOwnProperty.call(o, k));
};

/** A usable publish clock: valid Date, year 0001 to 9999, that round-trips through its own ISO string (a Date subclass whose `toISOString` lies is refused). */
export const isSnapshotClock = (v: unknown): v is Date =>
  v instanceof Date && !Number.isNaN(v.getTime()) && v.getUTCFullYear() >= 1 && v.getUTCFullYear() <= 9999 && new Date(v.toISOString()).getTime() === v.getTime();

/** Builder-side row date: only a valid Date or null. */
export const snapshotDateOrNull = (v: unknown, fail: SnapshotFail): Date | null => {
  if (v === null) return null;
  if (v instanceof Date && !Number.isNaN(v.getTime())) return v;
  return fail('BAD_ROW', 'date must be a valid Date or null');
};

/** Reader-side row date: ISO-8601 string with an explicit offset, or null; `undefined` marks a refused value. */
export const snapshotIsoToDate = (v: unknown): Date | null | undefined => {
  if (v === null) return null;
  if (typeof v !== 'string' || !SNAPSHOT_ISO_8601.test(v)) return undefined;
  const d = new Date(v);
  return Number.isNaN(d.getTime()) ? undefined : d;
};

/** Reader-side publish clock (`asOf`): a valid ISO string inside years 0001 to 9999; `undefined` marks a refused value. */
export const snapshotIsoToClock = (v: unknown): Date | undefined => {
  const d = snapshotIsoToDate(v);
  if (!d) return undefined;
  const y = d.getUTCFullYear();
  return y < 1 || y > 9999 ? undefined : d;
};

/** The JSON-safe form of a value, built ONCE: getters and `toJSON` run exactly once here, and BigInt, cycles and throwing accessors become the kind's typed build error. */
export const snapshotJsonSafe = (v: unknown, fail: SnapshotFail): unknown => {
  let text: string | undefined;
  try { text = JSON.stringify(v); } catch (e) { fail('BAD_ROW', `record is not JSON-serialisable (${e instanceof Error ? e.name : 'error'})`); }
  if (text === undefined) fail('BAD_ROW', 'record serialises to nothing');
  return JSON.parse(text);
};

/** Iterative depth of a parsed JSON value (an explicit stack, so a 200000-deep input cannot overflow the call stack); stops as soon as `limit` is exceeded. */
export const snapshotExceedsDepth = (root: unknown, limit: number): boolean => {
  const stack: [unknown, number][] = [[root, 1]];
  while (stack.length) {
    const [v, d] = stack.pop()!;
    if (!v || typeof v !== 'object') continue;
    if (d > limit) return true;
    for (const x of Object.values(v)) stack.push([x, d + 1]);
  }
  return false;
};

/** Object keys sorted by UTF-16 code unit order at every level, integer-like keys first (engine property order); arrays keep their order. `Object.fromEntries` defines own data properties, so a `__proto__` key stays data. Only called on values already bounded by `snapshotExceedsDepth`. */
export const snapshotCanonicalKeys = (v: unknown): unknown => {
  if (Array.isArray(v)) return v.map(snapshotCanonicalKeys);
  if (v && typeof v === 'object') return Object.fromEntries(Object.keys(v).sort().map((k) => [k, snapshotCanonicalKeys((v as Record<string, unknown>)[k])]));
  return v;
};

/** One record: JSON copy (once), depth bound, canonical key order. Every failure is the kind's typed `BAD_ROW`. */
export const snapshotRecordCopy = (record: unknown, fail: SnapshotFail, maxDepth = CONFIG_SNAPSHOT_MAX_RECORD_DEPTH): unknown => {
  const parsed = snapshotJsonSafe(record, fail);
  if (snapshotExceedsDepth(parsed, maxDepth)) return fail('BAD_ROW', `record nesting deeper than ${maxDepth}`);
  return snapshotCanonicalKeys(parsed);
};

export const snapshotDeepFreeze = <T,>(v: T): T => {
  if (v && typeof v === 'object' && !Object.isFrozen(v)) { Object.freeze(v); for (const x of Object.values(v)) snapshotDeepFreeze(x); }
  return v;
};
