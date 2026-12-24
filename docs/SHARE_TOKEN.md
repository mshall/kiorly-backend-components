# Secure sharing token (`@kiorly/platform/share-token`, 0.11.0, KUXF CAP-09)

Server half of secure sharing. The client half is `@kiorly/secure-sharing` (business-mobile `packages/secure-sharing`). Status: BUILT and FIXTURE_TESTED (in-memory store and fakes). Nothing is deployed, no real data, no credentials.

## Model in one page
| Piece | Rule |
|---|---|
| Share handle `shr_<26 chars>` | Public, non-secret, unguessable id. It is the ONLY thing in a link (built through `@kiorly/deep-links` `build()`). Alone it grants nothing. |
| Access code | 128-bit random, Crockford base32 (26 chars, shown as groups of four). Returned by `mint` ONCE; only `HMAC-SHA256(pepper, "share\0" + code)` is stored. Delivered by the sender through a different channel than the link. Never in a URL, preview, notification, audit event or log. |
| Expiry and counts | General: default 24 h, max 72 h, default 5 and max 20 accesses. Clinical: default 4 h, max 24 h, default 3 and max 5 accesses. Minimum 60 s. Out of bounds throws `SHARE_TTL_OUT_OF_BOUNDS` or `SHARE_ACCESS_LIMIT_OUT_OF_BOUNDS`; nothing is clamped. |
| Preview | `{v:1,state:"available",category,clinical,requiresCode:true,requiresVerification,expiresAt}`; unknown, malformed, expired, revoked and exhausted shares all return `{v:1,state:"unavailable"}`. No names, no resource or recipient reference, no tenant, no product. |
| Redeem | Right code (constant-time, dummy compare for unknown shares) and usable share: general scope returns a grant at once; a share with a recipient reference (always for clinical) returns `verification_required` and a challenge id, and the access is consumed only when `verify` succeeds. Wrong code: generic `denied`; five wrong codes or failed proofs lock the share (revoked, reason `locked`; the sender mints a new one). |
| Grant | `grt_<id>.<52 chars>`, stored as a keyed hash, valid at most 10 minutes and never past the share. Sent in a header by the app, never in a URL. |
| Authorize | The OWNING product calls `authorize(grant, {productKey, tenantId})` on every request that serves shared content. It re-reads the share each time: a revoke is effective at the next request. Another tenant or product gets null. The product serves only the returned `resourceRef`. |
| Revoke | Sender, or an actor the caller marks `canRevokeAny`, in the SAME tenant. One-way and idempotent; no un-revoke exists in the port. Works with the kill switch off. |
| Audit | `share.minted`, `share.preview`, `share.redeem`, `share.verify_started`, `share.verify`, `share.granted`, `share.authorize`, `share.revoked`, `share.revoke_denied`, `share.rate_limited`, `share.locked`, `share.disabled`: closed shape (ids, enumerations, counts). A failing sink fails the success path closed. |
| Kill switch | `kuxf.secure_sharing` via `isEnabled`: off = no mint, redeem, verify or authorize; revoke stays. A throwing flag read counts as off. |

## Adoption by a product (not done here)
1. Add additive tables for `ShareRecord` and `GrantRecord` in the product's own schema (own migration, no destructive change) and implement `ShareStore` with single-statement atomic updates (`tryConsumeAccess` is `UPDATE ... SET access_count = access_count + 1 WHERE share_id = $1 AND revoked_at IS NULL AND expires_at > $2 AND access_count < max_accesses RETURNING access_count`).
2. Provide the pepper from the secret manager (at least 32 bytes; rotate by shipping the new pepper next to the old one only when a re-hash path exists: not in 0.11.0), a `ShareAuthorizer` over the product's own permission check, an `AuditSink` into the product audit log, a shared `RateLimiter`, and for clinical shares a `RecipientVerifier` (a one-time code to the contact stored in the product, or a Passport step-up). The module never sees the channel or the contact.
3. Expose four endpoints: `POST mint` (authenticated, tenant actor), `GET preview/:shareId`, `POST redeem`, `POST verify` (public, rate limited, pass an opaque `subjectKey` derived with a keyed hash of the requester, never the address itself), and `POST revoke` (authenticated). Content endpoints call `authorize` first.
4. Keep `isEnabled` bound to `kuxf.secure_sharing`.

## What this entry deliberately does not do
No schema, no delivery of the code (the sender's app shows it once), no notification, no real recipient channel, no deployment. Limits are in-process in the memory limiter; a multi-instance deployment injects a shared limiter through `RateLimiter`.
