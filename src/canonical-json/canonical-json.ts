// Canonical (stable, key-sorted) JSON text: ONE implementation for the hashes, signatures and idempotency fingerprints that
// the Kiorly services each wrote by hand (14 copies found, W607). Output is byte-identical to every copy on JSON data
// (null, booleans, finite numbers, strings, arrays, plain objects); the copies disagree only on values JSON cannot carry,
// and those cases are explicit options here. See docs/CANONICAL_JSON.md and the differential suite.
//
// Rules (default options):
//  - object keys sorted by UTF-16 code unit (the default Array#sort), keys and strings written by JSON.stringify;
//  - object properties whose value is `undefined` are omitted; an `undefined` or missing (sparse) array element is written as `null`;
//    a top-level `undefined` is `null`;
//  - a non-finite number throws TypeError (`nonFinite: 'null'` writes `null`, as JSON.stringify does);
//  - bigint, function and symbol values throw TypeError (a silent drop or the text "undefined" would change a hash unseen);
//  - Date is written as `{}` like every existing copy (they only read own enumerable keys); `dates: 'iso'` writes the
//    JSON.stringify form, `dates: 'throw'` refuses it. Other objects with a toJSON method are NOT asked for it (same as the copies);
//  - no cycle detection of its own: set `maxDepth` to get a typed error instead of a stack overflow.

export interface CanonicalJsonOptions {
  /** Non-finite numbers (NaN, Infinity): 'throw' (default) or 'null' (JSON.stringify behaviour). */
  nonFinite?: 'throw' | 'null';
  /** Date values: 'empty' (default, `{}` like every existing copy), 'iso' (JSON.stringify string) or 'throw'. */
  dates?: 'empty' | 'iso' | 'throw';
  /** Deepest nesting allowed (the root is depth 0); deeper input throws Error('CANONICAL_JSON_TOO_DEEP'). Default: unlimited. */
  maxDepth?: number;
}

export const CANONICAL_JSON_TOO_DEEP = 'CANONICAL_JSON_TOO_DEEP';

export function canonicalJson(value: unknown, options: CanonicalJsonOptions = {}): string {
  const nonFinite = options.nonFinite ?? 'throw';
  const dates = options.dates ?? 'empty';
  const maxDepth = options.maxDepth ?? Number.POSITIVE_INFINITY;

  const walk = (v: unknown, depth: number): string => {
    if (depth > maxDepth) throw new Error(CANONICAL_JSON_TOO_DEEP);
    if (v === null || v === undefined) return 'null';
    switch (typeof v) {
      case 'string':
        return JSON.stringify(v);
      case 'boolean':
        return v ? 'true' : 'false';
      case 'number':
        if (!Number.isFinite(v)) {
          if (nonFinite === 'throw') throw new TypeError('canonicalJson: non-finite number');
          return 'null';
        }
        return JSON.stringify(v);
      case 'object': {
        if (Array.isArray(v)) return `[${Array.from(v, (x) => walk(x, depth + 1)).join(',')}]`; // Array.from visits holes as undefined (null), unlike map
        if (v instanceof Date) {
          if (dates === 'throw') throw new TypeError('canonicalJson: Date is not allowed');
          if (dates === 'iso') return JSON.stringify(v);
        }
        const o = v as Record<string, unknown>;
        const keys = Object.keys(o).filter((k) => o[k] !== undefined).sort();
        return `{${keys.map((k) => `${JSON.stringify(k)}:${walk(o[k], depth + 1)}`).join(',')}}`;
      }
      default:
        throw new TypeError(`canonicalJson: unsupported ${typeof v}`);
    }
  };
  return walk(value, 0);
}
