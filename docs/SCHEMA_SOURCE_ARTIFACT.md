# Schema-source release asset (gate G02, AH-C2 schema derivation)

Problem (MEASURED by W270): after `@kiorly/platform` became a pinned release asset, one Marketplace touchpoint stayed in a consumer's build and CI: the provider's `scripts/derive-schema.mjs --check` fetched the Marketplace repository at the `moved.json` `schemaSource` commit to read two files and derive the provider's OWN database schema.

Fix: the producer publishes exactly those two inputs **once**, as an immutable, content-addressed release asset; the consumer pins it by SHA-256 and never contacts the Marketplace.

## What is published
- Workflow `.github/workflows/release-schema-source.yml` (`workflow_dispatch` from `main`: `source_ref` = a commit on main with `ci-required` green, `mode` = `build-only` | `release`). Tag `schema-source-<first 12 hex of the schema commit>`; asset `kiorly-schema-source-<12 hex>.tgz` plus `.sha256`; a build provenance attestation is attached.
- Content (`tools/schema-source-artifact.mjs`): `schema-source/schema.prisma` and `schema-source/table-database-map.json` copied **verbatim** from the Marketplace at `moved.json` `schemaSource.sha`, and `schema-source/SOURCE.json` (schema version, Marketplace repo and commit, SHA-256 of each file, producer commit, run URL). Nothing is edited, filtered or merged. Inspect refuses any other entry, a schema without a model block, a map without a `models` object, a digest that does not match its file, and credential shapes.
- This is a derived, hashed build artifact, not a hand-maintained copy: it has no reader other than the consumer's derivation, a new schema commit means a new tag, and the Marketplace stays the only place the schema is edited.
- Immutable: the job stops when the tag or release exists. Nothing is edited or deleted.

## Where the Marketplace is still read
Only by this producer job, once per release, as two git blobs at the pinned schema commit (public repository, recorded in `SOURCE.json`). No consumer build, CI job or runtime reads it.

## Consumer pin
`libs.lock.json`: `"artifacts": { "schemaSource": { "url": ".../releases/download/schema-source-<12 hex>/kiorly-schema-source-<12 hex>.tgz", "sha256": "...", "schemaCommit": "<40 hex>" } }`. The consumer verifies the digest, the file digests in `SOURCE.json`, and that `schemaCommit` equals the `schemaSource` commit of its pinned platform package. Rollback = remove the pin (the consumer's old live-fetch path remains behind the absence of the pin).
