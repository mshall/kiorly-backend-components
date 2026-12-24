# Changelog

Semver, additive unless a major bump says otherwise. `@kiorly/platform` and the slim pack `@kiorly/flag-snapshot` share one version number.

## 0.3.1 (patch, tooling and docs; no runtime change)
- `tools/pack-slim.mjs`: `--out` no longer deletes anything. A non-empty `--out` is refused unless `--clean`; even with `--clean` only the tarball of the same name is overwritten. The tarball is packed inside the temporary stage and one file is copied out. (0.3.0 removed the whole `--out` folder.)
- `tools/pack-slim.mjs`: finds the compiler through `typescript/package.json` and its `bin`, so it runs when the repository or consumer has TypeScript 7 (whose `exports` map hides `bin/tsc`). Output is byte-identical under TypeScript 6.0.3 and 7.1.2.
- `tools/pack-slim.mjs`: `--contracts` must be an installed `node_modules/@kiorly/contracts`; an unpacked tarball fails early with a clear message.
- Tests: `tools/pack-slim.test.mjs` (out never deletes, TypeScript 7 layout, contracts check) and contract test B35b (a snapshot-carried launch lock closes on EXPIRED, D-RAD-3).
- Docs: `docs/FLAG_SNAPSHOT_CONSUMER.md` gains matrix rows 24-26, D-RAD-3, the two switches consumers saw (`KIORLY_FLAGS_LOCAL_OFF`, `KIORLY_FLAGS_TIMEOUT_MS`), the `meta()` superset, the recommended committed-tarball route and the pin trap.
- Compatibility: the compiled `@kiorly/flag-snapshot` is unchanged byte for byte relative to 0.3.0 apart from the version in its `package.json` and README title; tarballs already vendored by consumers stay valid.

## 0.3.0
- Slim pack `@kiorly/flag-snapshot` (W218): `tools/pack-slim.mjs`, `npm run pack:slim`.
