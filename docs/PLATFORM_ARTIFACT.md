# @kiorly/platform release asset (AH-D3 / ADR-214 P3, gate G02)

Problem (MEASURED by W261): a consumer that builds the pinned `@kiorly/platform` runs `tools/dev-setup.mjs`, which fetches the Marketplace repository's `schema.prisma` at the `moved.json` `schemaSource` sha to type the package against a generated client. A clean checkout of a consumer with the Marketplace blocked therefore fails at bootstrap.

Fix: build the package **once, here**, and let consumers pin the tarball by SHA-256 (`artifacts` section of `libs.lock.json`, shape in `docs/ARTIFACT_FETCH.md` and ADR-214 section 5.1). The consumer installs the verified tarball and never runs the package build, so it needs no Marketplace schema.

## What is built
- Workflow `.github/workflows/release-platform-artifact.yml`. Triggers: `workflow_dispatch` from `main` (input `source_ref`, input `mode` = `build-only` or `release`) and a pushed tag `platform-v<version>`.
- Guard (fail closed): the source commit must be a full sha, an ancestor of `origin/main`, with a successful `ci-required` check run. Tag runs must also match `package.json` version and the tag commit.
- Build: `node tools/dev-setup.mjs` then `node tools/pack-vendor.mjs` from a clean checkout of this repository only (the pinned libraries and the schema blob are fetched by sha, as in CI). The schema is a build input of this one producer build; it is NOT in the tarball.
- Inspect (`tools/platform-artifact.mjs`): refuses env files, key material, any `schema.prisma`, `.dev`, `node_modules`, `vendor`, nested archives, database files, spec files, devDependencies/scripts in `package.json`, or text matching a credential shape. The full file list is published.
- Assets on the release `platform-v<version>`: `kiorly-platform-<version>.tgz`, `.tgz.sha256`, `kiorly-platform-<version>.provenance.json` (source sha, tool versions, input `schemaSource` sha, pinned library refs, run URL), `kiorly-platform-<version>.files.txt`. A build provenance attestation is attached (public repository).
- Immutable: an existing release or tag without a release stops the job. Nothing is edited or deleted. Rollback = re-pin the previous version and digest.

## Use
Dispatch, from `main`: `gh workflow run release-platform-artifact.yml -f source_ref=<sha> -f mode=release`. Consumers add
`"artifacts": { "platform": { "version", "url": "https://github.com/mshall/kiorly-backend-components/releases/download/platform-v<version>/kiorly-platform-<version>.tgz", "sha256", "source" } }`.

## Not covered
Consumers still build their own Prisma client from their own schema (`--prisma-client`); the other pinned libraries are still built from their repositories until their own release assets exist (ADR-214 P2).
