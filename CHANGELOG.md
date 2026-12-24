# Changelog

Semver, additive unless a major bump says otherwise. `@kiorly/platform` and the slim pack `@kiorly/flag-snapshot` share one version number.

## 0.9.0 (minor, additive; AH-C1 payer-bound payment links, W342)
- `PayOrchestratorService.createPaymentLink` writes the payer onto the link row: `PayLinkIssue.payerSub` (the opaque Passport `sub`, the same value `PaymentIntent.sub` carries) is set by the same update that claims the idempotency key, so a keyed link is never unbound. A link issued without a payer keeps `null`.
- `exclusive`: the refusal `409 LINK_PAYER_CONFLICT` now also holds when the first payer's link exists but its payment row is not written yet (a crash between the two inserts); the link's own payer decides first, the payment's second. Same payer: `LINK_SUBJECT_BUSY` as before. Tenant and product scoped as before.
- Replay: a key used by another payer (or by none) is refused `409 IDEMPOTENCY_KEY_REUSED` at the link, before any payment is created or read back. A link from before the column (`payerSub` null) is bound once by a guarded update, only after its payment accepted that payer.
- Audit (`AuditLog`, resource `PayLinkIssue`): `pay.link_payer_bound` and `pay.link_payer_conflict`, with a one-way payer reference only, never the subject.
- Compatibility: REQUIRES the additive nullable column `PayLinkIssue.payerSub` in the owner's database (marketplace schema commit named by `moved.json` `schemaSource`; each consumer ships its own additive migration BEFORE adopting this version). Nothing else changes; a peer on an older pin never writes or reads the column.

## 0.8.0 (minor, additive; provider handle-reads wave 3)
- New marketplace-served read handle `analyticsAggregate` (`SVC.analyticsAggregate`, `SERVICE_HANDLE_EXPOSURE.analyticsAggregate`, type `AnalyticsAggregatePort` in `common/ports/analytics-aggregate.port`): `aggregate` (event counts per name and per care type and visit location over a window, market and provider scoped, counts only). Contract `analytics.event.v1` (`@kiorly/contracts` 2.3.0). Read only, strict and fail closed (typed 503; no `soft`). The write half of the contract is the event `analytics.event.recorded.v1` through the outbox, so it adds no handle command.
- Compatibility: nothing existing changes; a peer on an older pin simply does not serve `analyticsAggregate` (the provider keeps its current read until it adopts both pins).

## 0.7.0 (minor, additive; provider handle-reads wave 2)
- New marketplace-served read handle `reviewsPublic` (`SVC.reviewsPublic`, `SERVICE_HANDLE_EXPOSURE.reviewsPublic`, type `ReviewsPublicPort` in `common/ports/reviews-public.port`): `publicSummary` (per-provider rating count and sum plus the newest public comments) and `orgFeedback` (the newest public feedback rows of one product organisation). Contract `reviews.public-summary.v1` (`@kiorly/contracts` 2.2.0). Reads only, strict and fail closed (typed 503; no `soft`). The provider practitioner profile and dental site bind the remote client instead of reading the Review table.
- Compatibility: nothing existing changes; a peer on an older pin simply does not serve `reviewsPublic` (the provider keeps its current read until it adopts both pins).

## 0.6.0 (minor, additive; V21 P2 wave 1)
- New marketplace-served read handle `growthOwner` (`SVC.growthOwner`, `SERVICE_HANDLE_EXPOSURE.growthOwner`, type `GrowthOwnerPort` in `common/ports/growth-owner.port`): `slugSnapshot` (cursor snapshot of the public growth slugs) and `widgetPolicy` (the ACTIVE WIDGET_POLICY or `null`). Contracts `growth.slug-projection.v1` and `growth.widget-policy.v1` (`@kiorly/contracts` 2.1.0). Reads only, strict and fail closed (typed 503; no `soft`). The provider widget module binds the remote client instead of reading the marketplace tables.
- Compatibility: nothing existing changes; a peer on an older pin simply does not serve `growthOwner` (the provider keeps its current read until it adopts both pins).

## 0.5.1 (patch, no behaviour change)
- `media-purge` imports the CDN purge helpers through the package façade `platform/platform-public` instead of the adapter file, so a consumer's module-boundary test (cross-module imports only through `*-public`) passes with this package pinned.

## 0.5.0 (minor, expand step of an ownership move; V20.2 F-01 / D10)
- The partner registry (`PartnerRegistration`: client key, encrypted client and webhook secrets, base URL) is now owned by the PROVIDER. `PartnerRegistry` (`conn`, `webhookAuth`, `webhookSecret`, `webhookTarget`, `activeRegistrations`, `registration`, `list`, `upsert`, `seedDev`) reads and writes through `PROVIDER_OWNED_ACCESS` only; it no longer injects `MARKETPLACE_OWNED_ACCESS`. A Business deployment authenticates inbound partner events from its own database with the Marketplace absent; the Marketplace reaches the registry through the provider-owned port (the allowed direction).
- `partnerRegistration` is added to `PROVIDER_OWNED_DELEGATES` and `PROVIDER_OWNED_ACCESS_OPS` (count, create, findFirst, findMany, findUnique, update, upsert; no delete), `ZONE_READ_OWNER.PartnerRegistration` and `model-databases.json` say PROVIDER. `CommissionPartnerStatementService` and `PassportPartnerAuthService` take `PROVIDER_OWNED_ACCESS` as a NEW LAST constructor argument for the registration existence check (their replay ledger stays on the Marketplace access).
- Compatibility (expand, then contract): `partnerRegistration` stays in the MARKETPLACE lists for this one release so a peer on an older pin still answers; it is removed in the later contract release. Consumers must register a `ZoneReads` reader for `PartnerRegistration` in the provider zone and drop the Marketplace one when they adopt this version. No schema change here: the provider baseline already has the table; moving data is the idempotent backfill of the provider repository.

## 0.4.0 (minor, additive, opt-in; V20.2 F-04)
- `KIORLY_DEPLOYMENT_PROFILE=business-only` (exact string; any other value is the default profile) lets a Business deployment boot in production WITHOUT the secrets of capabilities it does not run: `KIORLY_CLIENT_SECRET` and `KIORLY_WEBHOOK_SECRET` (no `KIORLY_BASE_URL`), `PSP_FAKE_WEBHOOK_SECRET` (payment mode real), `WHATSAPP_WEBHOOK_SECRET` (WhatsApp not real). A secret that is set to a non-blank value is always checked (a published dev value still refuses); `FIELD_ENCRYPTION_KEY`, the record-share HMAC secret, the Rx verify secret and the partner secrets stay required in every profile.
- Fail closed: an exempt secret that is unset OR blank (an empty string from a compose `${VAR:-}` counts as unset) resolves to a random per-process value, never to the published dev default and never to an empty HMAC key. New exports in `common/security`: `isBusinessOnlyProfile`, `requiredSecretDefaults`, `scopedSecretRandom`, `scopedSecretFallback`, `PROFILE_SCOPED_SECRETS`.
- Compatibility: the default profile, development and test behaviour are unchanged (negative tests prove the default profile still refuses without each of the four). Consumers adopt by pin bump; nothing changes until they set the profile variable.

## 0.3.1 (patch, tooling and docs; no runtime change)
- `tools/pack-slim.mjs`: `--out` no longer deletes anything. A non-empty `--out` is refused unless `--clean`; even with `--clean` only the tarball of the same name is overwritten. The tarball is packed inside the temporary stage and one file is copied out. (0.3.0 removed the whole `--out` folder.)
- `tools/pack-slim.mjs`: finds the compiler through `typescript/package.json` and its `bin`, so it runs when the repository or consumer has TypeScript 7 (whose `exports` map hides `bin/tsc`). Output is byte-identical under TypeScript 6.0.3 and 7.1.2.
- `tools/pack-slim.mjs`: `--contracts` must be an installed `node_modules/@kiorly/contracts`; an unpacked tarball fails early with a clear message.
- Tests: `tools/pack-slim.test.mjs` (out never deletes, TypeScript 7 layout, contracts check) and contract test B35b (a snapshot-carried launch lock closes on EXPIRED, D-RAD-3).
- Docs: `docs/FLAG_SNAPSHOT_CONSUMER.md` gains matrix rows 24-26, D-RAD-3, the two switches consumers saw (`KIORLY_FLAGS_LOCAL_OFF`, `KIORLY_FLAGS_TIMEOUT_MS`), the `meta()` superset, the recommended committed-tarball route and the pin trap.
- Compatibility: the compiled `@kiorly/flag-snapshot` is unchanged byte for byte relative to 0.3.0 apart from the version in its `package.json` and README title; tarballs already vendored by consumers stay valid.

## 0.3.0
- Slim pack `@kiorly/flag-snapshot` (W218): `tools/pack-slim.mjs`, `npm run pack:slim`.
