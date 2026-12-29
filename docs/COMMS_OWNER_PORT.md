# CommsOwnerPort (0.41.0, W771, AH-C2 Phase B wave W1, task G2)

The comms owner keeps `Message` and `NotificationPreference`. After the database split a service that does not hold them (the Marketplace) reads the inbox, the channel switches, the frequency counts and the delivery status, and changes a channel switch, through this port instead of through its own Prisma client. Sends stay on the `notify` port; suppression stays on `SuppressionService`. Design: Clinic `_docs/separation/AH_C2_G2_COMMS_READ_PORT_DESIGN_2026-12-27.md`.

This release adds the port only. LOCAL is the default, nothing is routed, no consumer changes, no schema, no migration, no flag.

## The interface (`src/common/ports/comms-owner-port.ts`)

| Operation | Kind | Owner side | Key |
|---|---|---|---|
| `getPreferences` | read | the four channels, row or `DEFAULT` (`source`) | none |
| `listInApp` | read | `EngagementService.inbox` (INAPP, SENT, newest first, at most 100) | none |
| `countRecent` | read | 1 to 4 windows (at most 31 days), 1 to 50 template ids, channel not INAPP, status SENT and or SCHEDULED | none |
| `marketingSentSince` | read | `EngagementService.marketingSentSince` | none |
| `messageStatus` | read | by id and sub, by dedupeKey, or by allow-listed prefix; answers status, `templateId` and three notice params (`kind`, `ref`, `refType`) only | none |
| `activeTemplate` | read | **W1 addition (2026-12-29):** the ACTIVE `CommsTemplate` row for one key (newest version) as `{ key, version, subjectEn, subjectAr, textEn, textAr }` or `null`; no list-all, no other column | none |
| `setPreference` | command | `EngagementService.setPreference`; one-way ratchet | `commsOwnerKey.setPreference` (one per logical call) |
| `markRead` | command | `EngagementService.markRead` | `commsOwnerKey.markRead` |
| `requeueFailed` | command | FAILED to SCHEDULED under an allow-listed prefix (`LAB_RESULT_RELEASED:`), then `EngagementService.deliver` | `commsOwnerKey.requeueFailed` |
| `listSuppressions` | read | **W1 slice 2 (0.96.0):** super-admin suppression list, newest first, `take` 1..200 (default 100), active-only unless `includeLifted: true`; view `{ id, market, channel, reason, source, createdAt, liftedAt, hashTail }` (last 6 hash characters only) | none |
| `suppressionStatus` | read | **W1 slice 2 (0.96.0):** `{ id, liftedAt }` or `null` for the lift-request guard | none |
| `addSuppression` | command | **W1 slice 2 (0.96.0):** upsert by `(market, channel, addressHash)` — keyed hash only, never the raw address; same semantics as `SuppressionService.add` (repeat suppresses again) | `commsOwnerKey.addSuppression` |
| `liftSuppression` | command | **W1 slice 2 (0.96.0):** CAS `id + liftedAt null -> now`; `{ lifted }` | `commsOwnerKey.liftSuppression` |
| `activeDevices` | read | **W1 slice 3 (0.97.0):** active push devices of `sub`, newest `lastSeenAt` first, `take` 1..10 (default 10); view `{ id, platform, token, appVersion, locale, createdAt, lastSeenAt }` — the token is included because the sender addresses a push with it (never logged) | none |
| `listDevices` | read | **W1 slice 3 (0.97.0):** the presented device view — the same active rows **without the token** (device-list UI / counts); `take` 1..10 validated as on `activeDevices` | none |
| `devicesByIds` | read | **W1 slice 3 (0.97.0):** active devices **of `sub`** for 1..20 distinct safe ids (notification bindings); token included; revoked, unknown and another subject's ids are omitted | none |
| `deviceById` | read | **W1 slice 3 (0.97.0):** one active device by `id` **and** `sub`; `{ id }` only or `null` (another subject's device reads like a missing one) | none |
| `revokeDevice` | command | **W1 slice 3 (0.97.0):** revoke ONE active device by `id` **and** `sub`, or by `token` alone (exactly one; token 16..4096 characters — the registration bounds, no character rule); CAS on `revokedAt null`, `{ revoked }`; restrict-only, so no remote-enable opt-in is needed | `commsOwnerKey.revokeDevice` (nonce only; never a token or id) |

Rules (`assertCommsOwnerCall`, both sides of the wire): `sub` required on every call except `requeueFailed`, the suppression admin ops (`listSuppressions`, `suppressionStatus`, `addSuppression`, `liftSuppression` — the one deliberate cross-subject exception, bounded, no address and hash tail only) and `revokeDevice` by `token` (the token itself is the capability; a revoke by `id` requires `sub`); closed channel, source and prefix lists; bounded windows, template sets and pages; a state change needs an idempotency key of 8 to 120 safe characters, one per logical call (never a digest of the values: ON, OFF, ON are three effects); only `source: 'PATIENT'` may send `enabled: true` (`403 COMMS_OWNER_RATCHET` otherwise; `STOP_KEYWORD` and `SYSTEM` only disable or change quiet hours). No address, no message body and no other `params` key ever leaves the owner.

**W1 slice 2 addition (2026-12-29, 0.96.0) — suppression admin and STOP write.** `listSuppressions` / `suppressionStatus` / `addSuppression` / `liftSuppression` move the Marketplace super-admin suppression console and the inbound WhatsApp STOP write off the comms-owned `CommunicationSuppression` table. Reads return only `hashTail` (last six hash characters) and never the address or the full hash; `addSuppression` receives the keyed `addressHash` computed by the caller with the shared platform `addressHash()`, so the raw address never crosses the port; `liftSuppression` is a CAS command. `patient/consent/suppression.service.ts` stays owner-side.

**W1 slice 3 addition (2026-12-29, 0.95.0) — `templateId` on `messageStatus`.** `MessageStatusView` now also carries `templateId` (the row's template identifier, never a body or an address) so `patient-notice.resolve` can keep its `TEMPLATE_IDS` check while reading through the port. Additive field only: same ops, same queries, same subject scoping, same 3-param allow-list on `noticeParams`.

**W1 addition (2026-12-29, 0.94.0) — `CommsTemplate` source read.** A template key is `<product>.<name>` or the generic seed key `*.<name>` (the entityKey of every in-code generic source, e.g. `*.otp`); other shapes are `400 COMMS_OWNER_BAD_INPUT`. An odd editor entityKey is never sent to the port: `content-i18n.sourceOf` keeps its 404 `SOURCE_NOT_FOUND` for it.

**W1 addition (2026-12-29, 0.94.0) — `CommsTemplate` source read.** `activeTemplate` is the one read that is not subject-scoped: it takes a template key (`<product>.<name>`, e.g. `kiorly.otp`) and returns source texts only; a key is not personal data. It routes the last cross-owner `CommsTemplate` read in the kernel (`content-i18n.service.ts` `sourceOf('COMMS_TEMPLATE')`) through the owner port: LOCAL (default; the owner store reads the ACTIVE row) or REMOTE (`COMMS_OWNER_PORT_REMOTE=true`, signed call). No port wired or no ACTIVE row falls back to the in-code generic source only (`*.otp`), never to a local table read. Additive: no schema, no migration, no flag, no behaviour change in LOCAL for an existing ACTIVE row.

## Fail closed

REMOTE never answers a default: timeout, network, 5xx, 429, an open circuit or an unconfigured peer is `503 COMMS_OWNER_UNAVAILABLE` (`retrySameKey: true`). Caller helpers: `readPreferenceFailClosed` answers `{ enabled: false, known: false }` on any failure (the send is not made); `countRecentFailClosed` answers `null` (the cap is unknown, the caller defers). A row-less answer (`source: 'DEFAULT'`) comes from the owner only.

## LOCAL, REMOTE, the module

- `LocalCommsOwnerPort` wraps the owner's `EngagementService` (structural `CommsOwnerEngagement`, nothing copied) and a `CommsOwnerStore`; `PrismaCommsOwnerStore` holds the three queries that sat in the Marketplace (counts, status lookups, FAILED requeue).
- `RemoteCommsOwnerPort`: one signed call per operation through `HttpPortTransport` (port `comms-owner`, callee SHARED: `SEPARATION_PEER_SHARED_URL`, `SEPARATION_PORT_SECRET`, `SEPARATION_PORT_CALLER`).
- `COMMS_OWNER_PORT_REMOTE` (unset = LOCAL; `true` = REMOTE; anything else is a boot error; REMOTE without the owner URL and a 32+ character secret refuses to boot). The owner serves the port with `SEPARATION_PORT_COMMS_OWNER_SERVE=true` (`CommsOwnerPortHandlers`, registered on the owner's `PortRegistry`; serving without a registry refuses to start) and `SEPARATION_PORT_ALLOWED_CALLERS`.
- `CommsOwnerPortModule.register({ local: { inject, useFactory } })` in LOCAL (the owner's composition root builds `{ engagement, store }`); `register()` in REMOTE.

## Not in this release
The library route step (EngagementService reads and preference writes, `preference-centre`, `passport-v2-g1/hub` using the port in REMOTE mode), the Marketplace call-site swap (5 files), the owner endpoint wiring, and `EngagementService.enqueue` through `notify.send` in REMOTE mode (W1 `notify`).

## Rollback
Unset `COMMS_OWNER_PORT_REMOTE` (or revert the PR): LOCAL, nothing routed. No schema, no migration, no data change.

## Hardening (findings batch, 0.41.0)
- Subject scope: `sub` is required on every read including `messageStatus` by `dedupeKey` and by prefix; `requeueFailed` takes `sub`, touches only that subject's FAILED rows under an allow-listed prefix, at most 5 per call.
- `source` is a claim of the caller, not proof. Over the wire the owner refuses `enabled: true` unless `SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE=true` (default off); the ratchet is only as strong as `SEPARATION_PORT_ALLOWED_CALLERS`, and serving the port without that list refuses to boot.
- Commands carry `issuedAt` (ISO) and are refused when older than 15 minutes or more than 60 s ahead. A retry is the same command (same key, same body, same `issuedAt`); a caller that waits longer builds a new command with a new key. This keeps replay inside the 24 h idempotency record.
- `marketingSentSince`: `since` within the last 31 days, answer newest first, at most 200 rows, `truncated` says there were more. `messageStatus` by prefix is a per-subject read (at most 20 rows).

**W1 slice 2 note (2026-12-29, 0.96.0) — remote `liftSuppression` is inside the one-way consent ratchet.** Lifting a suppression turns messaging back on, so a REMOTE `liftSuppression` (over the port server, `ctx.remote === true`) answers `403 COMMS_OWNER_RATCHET` unless the owner opted in with `SEPARATION_PORT_COMMS_OWNER_ALLOW_REMOTE_ENABLE=true` (the same default-off owner opt-in as `setPreference enabled: true`); LOCAL calls are unaffected. `addSuppression` only restricts, so it needs no opt-in. Deploy order: owner (with the opt-in set where a remote console must lift) before the caller; an older owner answers 404 to the new ops. The port does not queue a refused/failed STOP: the caller keeps it retriable. `addressHash` derives from `FIELD_ENCRYPTION_KEY`, so caller and owner keys must match or a STOP is stored and never matches.

**W1 slice 3 addition (2026-12-29, 0.97.0) — DeviceToken registry gap ops.** `activeDevices` / `listDevices` / `devicesByIds` / `deviceById` / `revokeDevice` move the Marketplace's remaining push-device registry work off direct `DeviceToken` queries onto the owner. Semantics mirror the owner's `EngagementService` registry: at most 10 active devices per subject, newest `lastSeenAt` first (`take` 1..10), revoked rows are never returned, a token is unique and a revoked row is only revoked once (`revoked: true` for the active row, `false` afterwards). **Token exposure differs by op on purpose:** `listDevices` and `deviceById` never return a token; `activeDevices` / `devicesByIds` carry it because the caller builds a push target from it, and it must never be logged. Subject scoping: `activeDevices`/`listDevices`/`devicesByIds`/`deviceById` all require `sub` and never cross subjects (`devicesByIds` is the bounded explicit-id read of that subject: 1..20 distinct safe ids, for notification bindings). `revokeDevice` is a keyed restrict-only command (no enable ratchet): by `id` **and** `sub` (a wrong-subject or unknown id answers `revoked: false` and changes nothing) or by `token` alone (a dead push token reported by the provider; no `sub`). Token bounds match what registration stores (`engagement.controller.ts` `DeviceBody`: 16..4096 characters, no character rule), so any stored token can be revoked — a long or space-containing token included. Deploy order: **owner before caller**; an older owner answers 404 to the new ops, and a caller must pass `sub` on `devicesByIds` and on a revoke by `id`. `registerDevice` / `removeDevice` are NOT port ops in this slice: the Marketplace has no call sites for them; the owner's `EngagementService` methods stay owner-side.
