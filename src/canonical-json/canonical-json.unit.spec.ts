import { createHash } from 'node:crypto';
import { canonicalJson, CANONICAL_JSON_TOO_DEEP } from './canonical-json';
import { LEGACY_COPIES } from './canonical-json.legacy-copies.testutil';

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const nest = (n: number): unknown => { let v: unknown = 1; for (let i = 0; i < n; i++) v = [v]; return v; };

describe('canonicalJson: behaviour', () => {
  it('sorts keys at every level by UTF-16 code unit, independent of insertion order', () => {
    expect(canonicalJson({ b: 1, a: { d: 1, c: [{ z: 1, y: 2 }] } })).toBe('{"a":{"c":[{"y":2,"z":1}],"d":1},"b":1}');
    expect(canonicalJson({ b: 1, a: 2 })).toBe(canonicalJson({ a: 2, b: 1 }));
    expect(canonicalJson({ B: 1, a: 2, _: 3, '~': 4 })).toBe('{"B":1,"_":3,"a":2,"~":4}');
    // code-unit order, not code-point or locale order: U+FF5E (BMP) sorts after U+1F600 (surrogate pair D83D...)
    expect(canonicalJson({ '\uFF5E': 1, '\u{1F600}': 2, z: 3 })).toBe('{"z":3,"\u{1F600}":2,"\uFF5E":1}');
    // numeric-looking keys sort as strings ("10" < "2") and keep that order in the text
    expect(canonicalJson({ '2': 1, '10': 2, b: 3 })).toBe('{"10":2,"2":1,"b":3}');
  });
  it('keeps array order, nests, and writes primitives like JSON.stringify', () => {
    expect(canonicalJson([3, 1, [2, { b: 1, a: 2 }]])).toBe('[3,1,[2,{"a":2,"b":1}]]');
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(true)).toBe('true');
    expect(canonicalJson(false)).toBe('false');
    expect(canonicalJson(0)).toBe('0');
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson(1e21)).toBe('1e+21');
    expect(canonicalJson(0.1)).toBe('0.1');
    expect(canonicalJson('')).toBe('""');
    expect(canonicalJson([])).toBe('[]');
    expect(canonicalJson({})).toBe('{}');
  });
  it('undefined: property omitted, array element and top level null', () => {
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(canonicalJson([undefined, 1])).toBe('[null,1]');
    expect(canonicalJson(undefined)).toBe('null');
    expect(canonicalJson({ a: null })).toBe('{"a":null}');
    expect(canonicalJson({ a: undefined })).not.toBe(canonicalJson({ a: null }));
    // a sparse array hole is a missing element: null (the copies wrote an invalid `[1,,3]`)
    expect(canonicalJson([1, , 3])).toBe('[1,null,3]');
  });
  it('strings: escapes, unicode and lone surrogates exactly as JSON.stringify', () => {
    expect(canonicalJson('a"b\\c\n\u2028é\u{1F600}')).toBe(JSON.stringify('a"b\\c\n\u2028é\u{1F600}'));
    expect(canonicalJson('\ud800')).toBe('"\\ud800"');
    expect(canonicalJson({ 'é': 1, 'e\u0301': 2 })).toBe('{"e\u0301":2,"é":1}'); // no Unicode normalisation: NFC and NFD keys stay distinct
    expect(canonicalJson({ 'é': 'ü' })).toBe('{"é":"ü"}');
    expect(canonicalJson({ 'مرحبا': 'عالم' })).toBe('{"مرحبا":"عالم"}');
  });
  it('own enumerable string keys only; __proto__ as data key; null prototype; symbol keys ignored', () => {
    expect(canonicalJson(JSON.parse('{"__proto__":1,"a":2}'))).toBe('{"__proto__":1,"a":2}');
    expect(canonicalJson(Object.assign(Object.create(null), { b: 1, a: 2 }))).toBe('{"a":2,"b":1}');
    expect(canonicalJson({ [Symbol('k')]: 1, a: 1 })).toBe('{"a":1}');
    const inherited = Object.create({ inherited: 1 }); inherited.own = 2;
    expect(canonicalJson(inherited)).toBe('{"own":2}');
  });
  it('non-finite numbers: throw by default, null on request', () => {
    for (const n of [NaN, Infinity, -Infinity]) {
      expect(() => canonicalJson(n)).toThrow(TypeError);
      expect(() => canonicalJson({ a: [n] })).toThrow('non-finite');
      expect(canonicalJson(n, { nonFinite: 'null' })).toBe('null');
    }
    expect(canonicalJson({ a: [NaN, 1] }, { nonFinite: 'null' })).toBe('{"a":[null,1]}');
    expect(canonicalJson({ a: NaN }, { nonFinite: 'null' })).not.toBe(canonicalJson({ a: 0 }));
  });
  it('bigint, function and symbol values throw TypeError, at any depth', () => {
    expect(() => canonicalJson(BigInt(1))).toThrow(TypeError);
    expect(() => canonicalJson({ a: [BigInt(1)] })).toThrow(TypeError);
    expect(() => canonicalJson(() => 1)).toThrow(TypeError);
    expect(() => canonicalJson({ a: () => 1 })).toThrow('unsupported function');
    expect(() => canonicalJson(Symbol('x'))).toThrow(TypeError);
    expect(() => canonicalJson([Symbol('x')])).toThrow('unsupported symbol');
  });
  it('Date: {} like every existing copy by default, iso or throw on request; toJSON is not consulted for other objects', () => {
    const d = new Date('2026-12-27T10:00:00.000Z');
    expect(canonicalJson(d)).toBe('{}');
    expect(canonicalJson({ at: d })).toBe('{"at":{}}');
    expect(canonicalJson({ at: d }, { dates: 'iso' })).toBe('{"at":"2026-12-27T10:00:00.000Z"}');
    expect(canonicalJson([d], { dates: 'iso' })).toBe('["2026-12-27T10:00:00.000Z"]');
    expect(() => canonicalJson({ at: d }, { dates: 'throw' })).toThrow('Date');
    expect(canonicalJson(new Date(NaN), { dates: 'iso' })).toBe('null'); // JSON.stringify of an invalid date
    expect(canonicalJson(new Map([[1, 2]]))).toBe('{}');
    expect(canonicalJson(new Number(1))).toBe('{}');
    expect(canonicalJson(new Uint8Array([1, 2]))).toBe('{"0":1,"1":2}');
  });
  it('maxDepth: root is depth 0, deeper input throws CANONICAL_JSON_TOO_DEEP; unlimited by default; cycles are caught by a limit', () => {
    expect(() => canonicalJson(nest(64), { maxDepth: 64 })).not.toThrow();
    expect(() => canonicalJson(nest(65), { maxDepth: 64 })).toThrow(CANONICAL_JSON_TOO_DEEP);
    expect(() => canonicalJson(nest(65))).not.toThrow();
    expect(() => canonicalJson(nest(500))).not.toThrow();
    expect(() => canonicalJson(1, { maxDepth: 0 })).not.toThrow();
    expect(() => canonicalJson([1], { maxDepth: 0 })).toThrow(CANONICAL_JSON_TOO_DEEP);
    const cyc: Record<string, unknown> = { a: 1 }; cyc.self = cyc;
    expect(() => canonicalJson(cyc, { maxDepth: 64 })).toThrow(CANONICAL_JSON_TOO_DEEP);
  });
  it('does not mutate its input and is idempotent over a parse round trip', () => {
    const input = { b: [3, { y: 1, x: 2 }], a: 'é' };
    const snapshot = JSON.stringify(input);
    const out = canonicalJson(input);
    expect(JSON.stringify(input)).toBe(snapshot);
    expect(canonicalJson(JSON.parse(out))).toBe(out);
  });
  it('golden vectors: the bytes (and so the hashes and signatures built on them) are pinned', () => {
    const v = { z: [1, 2.5, null, true, 'x'], a: { b: 'é', c: {} }, '10': 0, '2': 0 };
    const text = '{"10":0,"2":0,"a":{"b":"é","c":{}},"z":[1,2.5,null,true,"x"]}';
    expect(canonicalJson(v)).toBe(text);
    expect(sha(canonicalJson(v))).toBe(sha(text));
    expect(sha(canonicalJson(v))).toBe('6dec140b1809df872adf5a378167256399c8573d09a16ae4afce5d1d694f1371');
  });
});

// ---------------------------------------------------------------------------------------------------------------------------------
// Differential: every hand-written copy against the shared implementation.
// ---------------------------------------------------------------------------------------------------------------------------------

function rng(seed: number): () => number { let s = seed >>> 0; return () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; }
const KEY_POOL = ['a', 'b', 'B', 'A', 'z', 'id', 'ID', 'name', '_', '-', 'a b', 'é', 'e\u0301', 'مرحبا', '日本', '\u{1F600}', '\uFF5E', '', '__proto__x', 'constructor', 'toString', 'x.y', 'k"q', 'k\\b', 'line\nbreak'];
const INT_KEYS = ['0', '1', '2', '10', '11', '100', '9'];
function gen(r: () => number, depth: number, intKeys: boolean): unknown {
  const t = Math.floor(r() * (depth > 4 ? 6 : 9));
  switch (t) {
    case 0: return null;
    case 1: return r() < 0.5;
    case 2: return Math.floor(r() * 2000) - 1000;
    case 3: return (r() - 0.5) * Math.pow(10, Math.floor(r() * 40) - 20);
    case 4: return ['', 'x', 'é', '\u{1F600}', 'a"b', 'line\nbreak', '\u2028', 'مرحبا', '\ud800', '0'].at(Math.floor(r() * 10));
    case 5: return Math.floor(r() * 1e9) * (r() < 0.5 ? 1 : -1);
    case 6: return Array.from({ length: Math.floor(r() * 5) }, () => gen(r, depth + 1, intKeys));
    default: {
      const o: Record<string, unknown> = {};
      const n = Math.floor(r() * 6);
      const pool = intKeys ? KEY_POOL.concat(INT_KEYS) : KEY_POOL;
      for (let i = 0; i < n; i++) o[pool[Math.floor(r() * pool.length)]] = gen(r, depth + 1, intKeys);
      return o;
    }
  }
}
const FIXED: unknown[] = [
  null, true, false, 0, 1, -1, 1.5, 1e21, 1e-7, 'x', '', 'é', '\u{1F600}', [], {}, [[]], [{}], { a: [] }, { a: {} }, { a: null }, [null],
  { b: 1, a: 2 }, { a: { d: 1, c: { f: 1, e: 2 } }, b: [3, 2, 1] }, { 'مرحبا': 'عالم', 'é': 1, 'e\u0301': 2, '\u{1F600}': 3, '\uFF5E': 4 },
  JSON.parse('{"__proto__":1,"a":2}'), JSON.parse('{"constructor":{"prototype":1},"toString":2}'),
  { amount: 1250, currency: 'EGP', lines: [{ sku: 'a', qty: 1 }, { qty: 2, sku: 'b' }], meta: { at: '2026-12-27T00:00:00.000Z', by: null } },
];

describe('canonicalJson: differential against every existing copy (byte for byte on JSON data)', () => {
  const corpus = (intKeys: boolean) => [...FIXED, ...Array.from({ length: 3000 }, (_, i) => gen(rng(1000 + i), 0, intKeys))];
  const safeCorpus = corpus(false);

  it('the corpus is meaningful (non-trivial, varied)', () => {
    const texts = new Set(safeCorpus.map((v) => canonicalJson(v)));
    expect(texts.size).toBeGreaterThan(1500);
    expect(safeCorpus.filter((v) => v && typeof v === 'object').length).toBeGreaterThan(1000);
  });
  it('there are 14 copies under test and each source path is listed once', () => {
    expect(LEGACY_COPIES).toHaveLength(14);
    expect(new Set(LEGACY_COPIES.map((c) => c.id)).size).toBe(14);
  });
  for (const c of LEGACY_COPIES) {
    it(`${c.repo} ${c.path} (${c.id}) equals canonicalJson on ${'JSON data without integer-like keys'}`, () => {
      for (const v of safeCorpus) expect(c.fn(v)).toBe(canonicalJson(v));
    });
  }
  it('integer-like object keys: 13 copies keep string order; the Provider copy reorders them numerically (a real difference)', () => {
    const withInt = corpus(true).filter((v) => /"(?:\d+)":/.test(JSON.stringify(v) ?? ''));
    expect(withInt.length).toBeGreaterThan(200);
    for (const c of LEGACY_COPIES) {
      let diffs = 0;
      for (const v of withInt) if (c.fn(v) !== canonicalJson(v)) diffs++;
      if (c.id === 'providerSiteModel') expect(diffs).toBeGreaterThan(0); else expect(diffs).toBe(0);
    }
    expect(LEGACY_COPIES.find((c) => c.id === 'providerSiteModel')!.fn({ '10': 1, '2': 2 })).toBe('{"2":2,"10":1}');
    expect(canonicalJson({ '10': 1, '2': 2 })).toBe('{"10":1,"2":2}');
  });
  it('the shared output is valid JSON that parses back to the same data', () => {
    for (const v of safeCorpus.slice(0, 1000)) expect(JSON.parse(canonicalJson(v))).toEqual(JSON.parse(JSON.stringify(v)));
  });
});

describe('canonicalJson: where the copies DIFFER from the shared default (recorded, asserted exactly)', () => {
  type Outcome = string | 'THROW';
  const out = (f: (v: unknown) => string, v: unknown): Outcome => { try { const r = f(v); return r === undefined ? 'UNDEFINED_RETURN' : r; } catch { return 'THROW'; } };
  const ALL = LEGACY_COPIES.map((c) => c.id);
  const except = (...ids: string[]) => ALL.filter((i) => !ids.includes(i));
  const EDGES: Array<{ name: string; value: () => unknown; differing: string[] }> = [
    { name: 'top-level undefined', value: () => undefined, differing: ['clinicAcquisition', 'clinicNurseVertical', 'marketplaceLabOrders', 'marketplaceSeoStableJson', 'providerSiteModel', 'bcCmsPublishStableJson'] },
    { name: 'undefined property (the copies write null, or the text "undefined", instead of omitting it)', value: () => ({ a: undefined, b: 1 }), differing: ['clinicPolicyPublish', 'marketplaceSeoStableJson', 'bcCountryPolicyAudit', 'bcCmsPublishStableJson', 'bcIdempotencyStableStringify'] },
    { name: 'undefined array element (4 copies write the invalid `[,1]`)', value: () => [undefined, 1], differing: ['clinicNurseVertical', 'marketplaceLabOrders', 'marketplaceSeoStableJson', 'bcCmsPublishStableJson'] },
    { name: 'sparse array hole (12 copies write the invalid `[1,,3]`)', value: () => [1, , 3], differing: except('providerSiteModel') },
    { name: 'NaN (default throws; 11 copies write null; 2 throw)', value: () => NaN, differing: except('clinicAcquisition', 'bcSyncFingerprint') },
    { name: 'Infinity', value: () => Infinity, differing: except('clinicAcquisition', 'bcSyncFingerprint') },
    { name: 'NaN property', value: () => ({ a: NaN }), differing: except('clinicAcquisition', 'bcSyncFingerprint') },
    { name: 'function value (copies: null, undefined text, or a drop)', value: () => () => 1, differing: except('clinicAcquisition', 'bcSyncFingerprint') },
    { name: 'function property', value: () => ({ a: () => 1 }), differing: except('clinicAcquisition', 'bcSyncFingerprint') },
    { name: 'symbol value', value: () => Symbol('x'), differing: except('clinicAcquisition', 'bcSyncFingerprint') },
    { name: 'object with a toJSON method', value: () => ({ toJSON: () => 'x' }), differing: except('clinicAcquisition', 'bcSyncFingerprint') },
    { name: 'nesting depth 65 (only the sync fingerprint refuses it)', value: () => nest(65), differing: ['bcSyncFingerprint'] },
    { name: 'bigint (every copy throws too)', value: () => BigInt(1), differing: [] },
    { name: 'Date, Map, boxed primitives, typed arrays (every copy agrees)', value: () => [new Date(0), new Map(), new Number(1), new Uint8Array(2)], differing: [] },
    { name: '-0, lone surrogate, __proto__ key, symbol keys, null prototype (every copy agrees)', value: () => [-0, '\ud800', JSON.parse('{"__proto__":1}'), { [Symbol('k')]: 1 }, Object.assign(Object.create(null), { b: 1, a: 2 })], differing: [] },
  ];
  for (const e of EDGES) {
    it(e.name, () => {
      const base = out((v) => canonicalJson(v), e.value());
      const differing = LEGACY_COPIES.filter((c) => out(c.fn, e.value()) !== base).map((c) => c.id).sort();
      expect(differing).toEqual([...e.differing].sort());
    });
  }
  it('options reproduce the sync-fingerprint and the null-on-NaN families exactly', () => {
    const fp = LEGACY_COPIES.find((c) => c.id === 'bcSyncFingerprint')!.fn;
    for (const v of [nest(64), nest(65), { a: [1, { b: null }] }, undefined, NaN]) expect(out((x) => canonicalJson(x, { maxDepth: 64 }), v)).toBe(out(fp, v));
    const nullFamily = ['clinicFlagSnapshot', 'clinicCommercialPolicy', 'bcGovernedAction', 'bcIdpPayloadDigest'].map((id) => LEGACY_COPIES.find((c) => c.id === id)!.fn);
    for (const v of [NaN, [Infinity], { a: -Infinity, b: undefined }, 1]) for (const f of nullFamily) expect(out((x) => canonicalJson(x, { nonFinite: 'null' }), v)).toBe(out(f, v));
  });
  it('the copies that kept `undefined` properties as text produce text that is not JSON (a defect, not a convention)', () => {
    for (const id of ['marketplaceSeoStableJson', 'bcCmsPublishStableJson']) {
      const f = LEGACY_COPIES.find((c) => c.id === id)!.fn;
      expect(() => JSON.parse(f({ a: undefined }))).toThrow();
    }
  });
});
