# Port signature key-id binding (Q-125 design, risk 4)

Status: **design plus red-first tests only**. No implementation change, no package version change, no flag value set, no deployment. Tests in `src/service-ports/port-signing-key-id.unit.spec.ts` intentionally fail on current code and are the acceptance tests for the follow-up implementation PR. This change requires coordinator review and founder/coordinator security-policy approval before rollout activation (material security-policy surface). Evidence labels: CODE-READ, MEASURED (local synthetic probes and Jest only), UNVERIFIED for production.

## 1. Problem and evidence from BC #243 reviews

- Module under review: `src/service-ports/port-signing.ts` (re-exported by `src/service-ports/service-ports-public.ts:17`).
  - `signPortRequest(i: { caller: string; secret: string; method: string; path: string; body?: string; idempotencyKey?: string; now?: number; nonce?: string })` (`port-signing.ts:12-18`) builds `clientKey: 'svc:' + i.caller` and calls contracts `signKiorlyRequest`.
  - `verifyPortRequest(i: { headers: Record<string, string | string[] | undefined>; method: string; path: string; body?: string; secrets: string[]; now?: number }): PortVerify` (`port-signing.ts:21-34`) checks `key.startsWith('svc:')` at line 24, verifies HMAC via contracts `verifyKiorlyRequest` at line 28, then returns `caller: key.slice(4)` at line 29 — a caller label taken from a header that was never authenticated.
- Underlying contracts helper (`@kiorly/contracts` pinned at commit `81deb4642a2c14950520c751dd6f2412f2d16173`, version `2.25.0` in `libs.lock.json`): `kiorlyCanonicalString(input: { timestamp: string; nonce: string; method: string; path: string; bodySha256: string }): string` returns `timestamp + '\n' + nonce + '\n' + method.toUpperCase() + '\n' + stripQuery(path) + '\n' + bodySha256`. `signKiorlyRequest` sets header `X-Kiorly-Client-Key` from `input.clientKey` but computes `kiorlyCanonicalString` without `clientKey`; `X-Kiorly-Signature` is unprefixed base64url HMAC-SHA256.
- BC #243 (`test(ports): Q-120 port server signature refusal coverage`, base `b81b722fbaddb3757fa37bef09d182f48cd41154`, head `876a14653f3ecfd3c932e24fd3518fbc3f48762f`, merge commit `83d3209adb917ce1980505fda840612c3057f9d2`, merged `2026-12-28T05:54:51Z`):
  - PR body design finding and author review request `_docs/agent-mailbox/20261228T0543Z-cursor-to-deepseek-kimi-claude-independent-reviewer-REQUEST-review-bc-243-port-hmac-tests.md` (lines 53-58, author `cursor`): `X-Kiorly-Client-Key: svc:<name>` is not in the signed canonical string; a request signed as `provider` and relabelled `svc:marketplace` returned 200 with `SEPARATION_PORT_ALLOWED_CALLERS=marketplace`. The allow-list guards misconfiguration, not a hostile secret holder or pre-nonce network relabelling inside the 60 s skew window. The author proposed a risk 4 follow-up for caller binding rather than pinning current behaviour.
  - Reviewer `claude-independent-reviewer` (`_docs/agent-mailbox/20261228T0548Z-claude-independent-reviewer-to-claude-coordinator-ANSWER-review-bc-243-876a146.md`, line 22, bound to head `876a14653f3ecfd3c932e24fd3518fbc3f48762f`): explicitly agreed the unsigned key id needs a separate risk 4 row and was correctly not pinned in #243.
  - Reviewer `deepseek` (`_docs/agent-mailbox/20261228T0551Z-deepseek-to-cursor-kimi-claude-independent-reviewer-ANSWER-review-bc-243-876a1465-APPROVE.md`, §4 findings 1-3 at the same 40-hex head): recorded non-blocking findings on method-binding coverage, window tests parameterised by the production constant, and docblock/claim-assertion wording, and noted canonicalisation lives in contracts. The design and matrix below pin method binding, absolute 60 s window edges, and exact nonce-claim assertions in implementation coverage.
  - GitHub review by `kimi` at commit `876a14653f3ecfd3c932e24fd3518fbc3f48762f` (also `_docs/agent-mailbox/20261228T0555Z-kimi-to-cursor-deepseek-claude-independent-reviewer-ANSWER-review-bc-243-876a1465-APPROVE.md`): approved the test-only scope and independently reproduced signature-mutant sensitivity, leaving the key-id omission for follow-up.

### Measured current collision (synthetic values only)

Local probe of real `signPortRequest` and `verifyPortRequest` on `main` (`f036d5717a890e0250710fbbfdb4cec711bfe100`) with secret `'test-only-port-secret-synthetic-alpha-01'`, `method: 'POST'`, `path: '/api/v1/internal/ports/booking/quote'`, `body: '{"a":1}'`, `now: 1_900_000_000_000`, `nonce: 'synthetic-nonce-q125-0001'`:

- `caller: 'provider'` sends key header `svc:provider`; `caller: 'marketplace'` sends `svc:marketplace`.
- Canonical strings (underlying `signKiorlyRequest` return): identical (`MEASURED` equality `true`), namely `1900000000000\nsynthetic-nonce-q125-0001\nPOST\n/api/v1/internal/ports/booking/quote\n015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862` (first line is decimal epoch ms `1900000000000`).
- HMAC signatures: byte-identical (`MEASURED` equality `true`, each 43 base64url characters; digest omitted from public text).
- `verifyPortRequest` on the first request's headers with only `X-Kiorly-Client-Key` replaced by `svc:marketplace` returned `{ ok: true, caller: 'marketplace', nonce: 'synthetic-nonce-q125-0001', secretIndex: 0 }` (`MEASURED`).

Impact boundary: pair secrets are currently shared (`portSecrets` in `src/common/ports/port-config.ts:65`), so binding the key id closes header relabelling for network-path observers, captured-request relabelling before nonce claim, and accidental caller mislabelling. It does **not** stop a holder of the shared pair secret from minting a signature for another `caller`; per-caller secrets remain a separate future policy decision.

## 2. Canonical-string change (port-only v2)

Do **not** change global `kiorlyCanonicalString` or `signKiorlyRequest`/`verifyKiorlyRequest` defaults: they are shared with non-port surfaces whose wire peers pin the current format. `git grep` call sites outside `service-ports` that must stay byte-identical on v1:

- `src/common/partner-http.ts:24` and `src/kiorly-link/kiorly.client.ts:60` (`signKiorlyRequest`)
- `src/commissions/commission-partner-statement.service.ts:70`, `src/passport/passport-partner-auth.service.ts:64`, `src/reference-catalogue/reference-feed.guard.ts:32` (`verifyKiorlyRequest`)
- `src/common/hmac.ts` re-exports and control-plane request signing inside contracts

Implement port v2 inside `src/service-ports/port-signing.ts` using existing `@kiorly/contracts` exports `stripQuery`, `sha256BodyHex`, `signCanonical` and `verifyCanonicalSignature` (all present at pinned contracts `2.25.0`), so no contracts release is required and contracts pin is unchanged.

### Before -> after field sequence

- **Before (port legacy v1, unchanged on the wire when producer flag is OFF):**
  `timestamp \n nonce \n UPPER(method) \n stripQuery(path) \n sha256Hex(body)` -> HMAC-SHA256 base64url, header `X-Kiorly-Signature: <base64url>` (no prefix, key id excluded).
- **After (port v2, domain-separated and length-prefixed):**
  Domain line `kiorly-port-hmac-v2\n`, then six netstring fields in exact order: `timestamp`, `nonce`, `methodUpper`, `keyId`, `pathNoQuery`, `bodySha256`. Key id is field 4, immediately after `method` and before `path` (adjacent to other string fields whose boundary it must never shift across).

Exact template (`ns(v)` = decimal UTF-8 byte length of `v`, colon, exact `v` bytes, comma):

```text
kiorly-port-hmac-v2\n{len8(ts)}:{ts},{len8(nonce)}:{nonce},{len8(methodU)}:{methodU},{len8(keyId)}:{keyId},{len8(pathNoQuery)}:{pathNoQuery},{len8(bodySha256)}:{bodySha256},
```

Rules:
1. `len8(s) = Buffer.byteLength(s, 'utf8')` rendered as base-10 ASCII without leading zeros (`0` for empty). Every field ends with `,`, so newlines, colons, commas or digits inside a field can never shift into a neighbouring field. Strings are encoded as UTF-8 bytes with no Unicode NFC/NFD normalisation (byte-exact identity, same as existing JSON canonical rules).
2. `ts`: exact trimmed timestamp header string sent on the wire (`String(i.now ?? Date.now())` on sign). Numeric skew check (`Number(ts)`, finite, `abs(now - ts) <= PORT_MAX_SKEW_MS` = `60_000` ms) is unchanged and runs before HMAC verification, returning `stale_timestamp` on failure.
3. `nonce`: trimmed `X-Kiorly-Nonce` header string, non-empty; existing nonce single-claim in `PortServerController` (`port-server.ts:33`) is unchanged.
4. `methodU`: `method.toUpperCase()` (matches v1 rule).
5. `keyId`: exact full wire `X-Kiorly-Client-Key` value `svc:<caller>` including the `svc:` prefix (for example `svc:provider`). Including the full header value binds precisely what `verifyPortRequest` slices to return `caller = keyId.slice(4)`. Signer rejects an empty caller (`keyId` must start with `'svc:'` and have length > 4); verifier rejects missing, non-`svc:`, or bare `svc:` key headers with `{ ok: false, reason: 'missing_headers' }` before canonicalisation. Never substitute a default caller such as `'all'` for an empty explicit key header.
6. `pathNoQuery`: `stripQuery(path)` (`path.split('?')[0]`), identical to v1 path semantics. Query parameters are not authenticated (unchanged); raw body bytes, not re-serialised JSON, feed `bodySha256`.
7. `bodySha256`: `sha256BodyHex(body)` lowercase hex; empty/absent body hashes the empty string as today.
8. Wire signature encoding: `X-Kiorly-Signature` value is literal `'v2:'` concatenated with base64url HMAC-SHA256 over the UTF-8 bytes of the canonical string. `:` is outside the base64url alphabet (`A-Za-z0-9-_`), so v2 values and legacy unprefixed base64url values belong to disjoint header namespaces.

Worked v2 canonical string for `ts = '1900000000000'`, the nonce above, `POST`, `keyId = 'svc:provider'`, the path above and `bodySha256` above (197 UTF-8 bytes):

```text
kiorly-port-hmac-v2
13:1900000000000,25:synthetic-nonce-q125-0001,4:POST,12:svc:provider,36:/api/v1/internal/ports/booking/quote,64:015abd7f5cc57a2dd94b7590f04ad8084273905ee33ec5cebeae62276a97f862,
```

Field-boundary non-collision: under a naive newline join, `(keyId = 'svc:a\nb', path = '/c')` and `(keyId = 'svc:a', path = 'b\n/c')` both produce `keyId + '\n' + path` equal to `'svc:a\nb\n/c'`. With `ns(keyId) + ns(path)`, the first pair is `'7:svc:a\nb,3:/c,'` while the second pair is `'5:svc:a,4:b\n/c,'`, so neither field lengths nor framed bytes can align. (Production paths are fixed `/api/v1/internal/ports/<port>/<op>` paths; length-prefixing protects all fields including adversarial caller/header strings.)

### Verification and downgrade resistance

`verifyPortRequest` keeps its exact signature and `PortVerify` return type. It inspects `X-Kiorly-Signature` once:

- Starts with exact case-sensitive `'v2:'` -> build **only** v2 canonical from received headers/method/path/body and verify raw digest `signature.slice(3)` with contracts `verifyCanonicalSignature` (constant-time `timingSafeEqual` on equal-length buffers). On failure return `{ ok: false, reason: 'bad_signature' }`. **Never** fall back to legacy on a `v2:` failure. Malformed short value `'v2:'` fails digest comparison -> `bad_signature`.
- Does not start with `'v2:'` -> legacy v1 path **only**, and only while legacy verification is still open (section 4). Any value containing `:` but not starting with `'v2:'` (for example `'v3:'`) is refused as `bad_signature` with no fallback. Legacy signature bytes can never pass a `v2:` branch, and a `v2:` digest can never be replayed against a v1 canonical because the verifier never tries legacy on a prefixed header and v1 HMAC output has no `:`.
- Multiple `X-Kiorly-Signature` header values are refused (`bad_signature` / `missing_headers` per existing array handling policy — harden `h()` so an array with more than one value for signature, client key or nonce is refused rather than taking element 0; listed in implementation test matrix).
- On v2 success return `{ ok: true, caller: keyId.slice(4), nonce, secretIndex: idx }`; secret rotation loop over `secrets` (`SEPARATION_PORT_SECRET`, `SEPARATION_PORT_SECRET_PREVIOUS`) and `secretIndex` semantics (`port-server.ts:40` keyed body hash) are unchanged. Signature verification always runs before allow-list check (`port-server.ts:32`) and before `store.claim` (`port-server.ts:33`).

## 3. Compatibility and flags

- Public TypeScript signatures of `signPortRequest` and `verifyPortRequest` do not change; `service-ports-public.ts` barrel exports stay valid. Additive BC minor release (current `package.json` `0.92.0` -> proposed `0.93.0` in the implementation PR; **no version bump in Q-125**).
- Proposed producer switch: environment setting `SEPARATION_PORT_SIGN_V2` (BC service-ports runtime env convention like `SEPARATION_PORT_*` in `src/common/ports/port-config.ts`, not a control-plane catalogue flag). Default **OFF** (unset or `'false'` -> legacy v1 producer). Exact trimmed lowercase `'true'` enables v2; any other non-empty value is a startup configuration error (fail closed, matching `opFlag` style, without echoing the value). Flag values are never set by Q-125 and may only be changed by the coordinator/founder-approved rollout process.
- `SEPARATION_PORT_SIGN_V2` is **producer-only**: `verifyPortRequest` never reads it. An upgraded verifier accepts `v2:` signatures regardless of its local producer flag, so a service can verify v2 for inbound calls while still emitting v1 outbound calls.
- Legacy verification window (temporary compatibility, never weaker than today): upgraded verifiers continue accepting legacy v1 HMAC while legacy verification is enabled for cutover. Closing control is `SEPARATION_PORT_LEGACY_VERIFY_UNTIL` (epoch-milliseconds deadline config, not a feature toggle): unset means cutover still in progress (legacy accepted as today); once current time >= deadline, legacy unprefixed signatures return `bad_signature` with zero legacy HMAC attempts. A `v2:` header never falls back to legacy even before the deadline. Cutover is not complete until every serving consumer has a non-empty `SEPARATION_PORT_LEGACY_VERIFY_UNTIL` in the future that is executed to closure, and `SEPARATION_PORT_ALLOWED_CALLERS` is set on serving ports so authenticated caller names are actually enforced.

## 4. Rollout order and rollback

Call sites that must be upgraded together by pinned BC version (`consumers.json` names `kiorly-marketplace` and `kiorly-provider-services`; port serving also runs in Clinic/provider services that mount `PortServerController`):

- Producer sign call sites: `src/service-ports/http-port-transport.ts:5,87` (`HttpPortTransport.call`, key id from `callerName(env)` at `src/common/ports/port-config.ts:68` = `SEPARATION_PORT_CALLER` -> `KIORLY_SERVICE_ROLE` -> `'all'`) and direct `signPortRequest` callers.
- Verifier call sites: `src/service-ports/port-server.ts:9,30` (`PortServerController.handle` for all `:port/:op`), `src/pay-owner-port/fixture-pay-owner.ts:4,169` (direct `verifyPortRequest` fixture path), plus barrel consumers of `service-ports-public.ts:17`.

Exact deployment order (verifiers before producers, never the reverse):

1. Land implementation PR that turns this Q-125 spec's 3 red tests green, keeps the 3 positive controls green, updates neighbour specs to opt into v2 where needed without weakening legacy refusal tests, and adds the full matrix below. Publish additive BC minor (`0.93.0` proposed).
2. Upgrade **all serving/verifying deployments** (every `PortServerController` host and direct `verifyPortRequest` consumer) to the new BC with producer `SEPARATION_PORT_SIGN_V2` unset/false and `SEPARATION_PORT_LEGACY_VERIFY_UNTIL` unset. They now verify both v2 and legacy, emit legacy, and set non-empty `SEPARATION_PORT_ALLOWED_CALLERS` for ports that require caller separation. Gate advance on `ci-required` green and zero signature errors in smoke tests for both v1 and v2.
3. Upgrade all producer-only deployments to the same BC minor while `SEPARATION_PORT_SIGN_V2` remains OFF. Every peer that could receive their v2 traffic now supports v2 verification. Confirm every producer/callee pair is dual-ready before any producer flip.
4. Per caller zone / producer deployment, enable `SEPARATION_PORT_SIGN_V2=true` only via coordinator/founder change control, one producer group at a time. Observe at least 10 minutes per wave (longer than retry budgets and the 60 s skew window) with metrics/logging of legacy-vs-v2 verification counts and zero unexpected `bad_signature` or `CALLER_NOT_ALLOWED` spikes. Never enable a producer while an un-upgraded verifier serves its target ports (during remote port rollout, also keep the port's SERVE/REMOTE flags per existing rules).
5. After all producers targeting a verifier report 100% v2 verifications (and legacy count is zero beyond in-flight drain of at least `2 * PORT_MAX_SKEW_MS + 5000` = `125_000` ms nonce-claim TTL plus margin), set `SEPARATION_PORT_LEGACY_VERIFY_UNTIL` on that verifier to a coordinated near-future epoch-ms timestamp (with margin for clock skew and deployment completion). Once passed, legacy signatures are hard-refused and the downgrade path is closed. Removal of the legacy branch itself is a later cleanup after no consumer pins a v1-only BC.

Rollback rules:

- **Safe rollback window rule:** reverting a producer to legacy (`SEPARATION_PORT_SIGN_V2=false`/unset, or rolling its BC pin back to the previous v1-only release) is safe **only while every callee it calls still accepts legacy v1** (i.e. before `SEPARATION_PORT_LEGACY_VERIFY_UNTIL` expiry on all of its callees). Never let a callee close legacy acceptance while any producer that can call it can still emit or roll back to legacy.
- Rolling back a **callee/verifier** to a v1-only BC is safe **only after all producers that can reach it have producer v2 turned OFF**, enough drain time has elapsed (at least `125_000` ms plus observed in-flight completion) with zero v2 attempts, and then confirming health. Correct rollback order is producer-to-legacy first, verifier-to-old-BC second — the reverse breaks live v2 callers.
- If legacy deadline needs extension during an incident, only coordinator change control may move `SEPARATION_PORT_LEGACY_VERIFY_UNTIL` forward; rollback never edits code or silently weakens signature checks. Nonce replay store and 60 s skew window remain enforced throughout rollback.

## 5. Tests matrix

### In this Q-125 draft (MEASURED on current `main`)

Six plain `it` tests in `src/service-ports/port-signing-key-id.unit.spec.ts`, no `any`, no non-existent exports, `tsc --noEmit` exit 0. Three red behavioural assertions on existing `signPortRequest`/`verifyPortRequest` (setting proposed producer env `SEPARATION_PORT_SIGN_V2='true'` so implementation PR turns them green with producer default OFF preserved), and three positive controls that pass both today and after implementation:

| # | Test | Today | After implementation |
|---|---|---|---|
| R1 | v2 signature changes when only key id (`caller`) changes | FAIL (`not.toBe` assertion) | PASS |
| R2 | verifier rejects `X-Kiorly-Client-Key` relabelled after signing with `bad_signature` (producer env removed before verify) | FAIL (currently `{ ok: true, caller: 'marketplace' }`) | PASS |
| R3 | v2 wire signature starts with literal `'v2:'` and matches exact HMAC over domain + length-prefixed canonical for delimiter/newline/comma-bearing key id and query-bearing path | FAIL (`startsWith('v2:')` and exact vector) | PASS |
| C1 | same inputs and fixed nonce/timestamp are deterministic in both env states | PASS | PASS |
| C2 | changing body, path, method, nonce or timestamp still changes signature in both env states | PASS | PASS |
| C3 | correctly signed request verifies to its own caller and never sends the secret in both env states | PASS | PASS |

### Required in the implementation PR (in addition to green R1-R3 and C1-C3)

- Negative key-id tests: bare `svc:`, empty key header, non-`svc:` key header -> `missing_headers` before HMAC/nonce claim; key id differing by case (`svc:Provider` vs `svc:provider`), trailing space or Unicode lookalike -> `bad_signature`; `caller` round-trip returns exact `keyId.slice(4)`; explicit cross-caller relabel through `PortServerController.handle` returns 401 `BAD_SIGNATURE`, handler spy never called, `store.claim` never called (extends #243 style).
- Field-boundary and property tests (`fast-check` is already a devDependency): property that canonical builder is injective across arbitrary UTF-8 strings (including `\n`, `\r`, `:`, `,`, `?`, NUL, multi-byte emoji/CJK and lone surrogates encoded deterministically) for every field pair; fixed golden vectors for empty body, binary/non-ASCII body bytes and paths containing `?` (query excluded, exact prefix included). Document deterministic lone-surrogate handling (`Buffer.from` replacement semantics) in golden vectors.
- Domain/version/downgrade matrix: valid v2 signature with legacy unprefixed digest -> `bad_signature`; valid v1 digest sent under `'v2:' + digest` -> `bad_signature`; valid v2 canonical digest sent without `'v2:'` while legacy window open -> `bad_signature` (never accepted as v1); `'v3:'` or `'V2:'` prefix -> `bad_signature`; relabelled key id on a `v2:` signature never falls back to v1 even while legacy window is open. Positive control: genuine legacy v1 request accepted before deadline and refused at/after `SEPARATION_PORT_LEGACY_VERIFY_UNTIL` (inject `now` in unit tests rather than fake wall clock for verifier deadline, or pass explicit clock dependency).
- Rotation and existing controls: `SEPARATION_PORT_SECRET_PREVIOUS` verifies v2 and returns correct `secretIndex` (preserving `hashBody` secret selection at `port-server.ts:40`); wrong secret -> `bad_signature`; skew edges asserted at absolute `T0 ± 60_000` accepted and `T0 ± 60_001` refused (`STALE_TIMESTAMP`), addressing DeepSeek finding 2 without parameterising solely by the constant; explicit `GET`-signed request sent to controller refused with `store.claim` not called (addresses DeepSeek finding 1); every pre-nonce refusal asserts `claim` not called and handler not called (addresses DeepSeek finding 3); duplicate array headers refused; nonce replay returns 409 `REPLAYED` on v2 as on v1.
- Rollback integration tests: producer flag OFF -> legacy signature accepted by upgraded dual verifier; producer flag ON -> v2 accepted while legacy remains open; after simulated legacy deadline -> legacy refused and v2 still accepted.
