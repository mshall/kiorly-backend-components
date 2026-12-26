# canonicalJson (stable key-sorted JSON text)

`import { canonicalJson } from '@kiorly/platform/canonical-json'` (namespace export: `canonicalJson.canonicalJson(value, options?)`).

Use it wherever a hash, HMAC, signature or idempotency fingerprint is computed over a structure: the text depends only on the data, never on key insertion order.

| Rule | Behaviour |
|---|---|
| Key order | UTF-16 code unit order at every level (default `Array#sort`), including integer-like keys (`"10"` before `"2"`) |
| Primitives, strings | `JSON.stringify` (escapes, lone surrogates as `\udXXX`, `-0` as `0`) |
| `undefined` | property omitted; array element or sparse hole `null`; top level `null` |
| NaN, Infinity | `TypeError` (`nonFinite: 'null'` writes `null`) |
| bigint, function, symbol | `TypeError` |
| Date | `{}` like every earlier copy (`dates: 'iso'` or `'throw'` available) |
| Other objects | own enumerable string keys; `toJSON` is not called; Map and Set are `{}` |
| Depth | unlimited; `maxDepth: n` throws `CANONICAL_JSON_TOO_DEEP` (also stops cycles) |

Migrating a caller: the output must not change for data already signed or stored. The differential suite shows, for 14 earlier copies, where they differ from this function. Choose the options that reproduce the caller (`maxDepth: 64` for the sync fingerprint, `nonFinite: 'null'` for the null-on-NaN family) and pin the caller's own golden vectors before deleting its copy.
