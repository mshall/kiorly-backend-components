# Changelog

Semver, additive unless a major bump says otherwise. `@kiorly/platform` and the slim pack `@kiorly/flag-snapshot` share one version number.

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
