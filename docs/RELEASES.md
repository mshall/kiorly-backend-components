# Release coordination (shared packages)

Small, additive process so concurrent PRs do not collide on versions or on `CHANGELOG.md`. Applies to `kiorly-backend-components` (`@kiorly/platform`, `@kiorly/flag-snapshot`); the same table and fragment format is meant to be copied unchanged into `kiorly-ui-components` and `kiorly-contracts` (each repo keeps its own `docs/RELEASES.md`; no shared file across repos).

## 1. Version reservation

Before bumping `package.json`, add ONE row to the table below in your PR (the only shared-file edit a PR makes). One row per package and version. Format: `| package | version | holder (PR number and branch) | status |`, status `RESERVED` (open PR) or `RELEASED` (merged; the coordinator or release script flips it at release time).

`npm run check:releases` fails when the same package+version is held by different holders in this file. `node tools/release-reservations.mjs --open-prs` also compares against the reservation table of every open PR head (needs `gh`; a bump without a table row is not seen, and any `gh` error other than a missing file fails the check); run it before pushing a bump. A reservation never needs founder approval; the coordinator may re-assign a slot, record that in the PR.

<!-- reservations:start -->
| package | version | holder | status |
|---|---|---|---|
| @kiorly/platform | 0.110.0 | PR 273 / deepseek/q794-slice1 | RELEASED |
| @kiorly/platform | 0.111.0 | PR 281 / deepseek/q853-export-deliver-dto | RESERVED |
<!-- reservations:end -->

## 2. Changelog fragments (no shared-file edit per PR)

Do not edit `CHANGELOG.md` in a feature PR. Add `release-fragments/<branch-slug>.md`:

```
package: @kiorly/platform
bump: minor

What changed, in the existing CHANGELOG style (Version slot, additive surface, tests, not-in-this-slice).
```

At release time the releaser concatenates the fragments for the package into one `CHANGELOG.md` section under the reserved version, then deletes the fragments in the same release commit. Fragment names are unique per branch, so two PRs never touch the same file. `parseFragment` in `tools/release-reservations.mjs` defines the format (package, `bump: patch|minor|major`, non-empty body).

## 3. Release order (dependency graph)

Measured from package manifests: `@kiorly/platform` declares `@kiorly/contracts` as a peer dependency (vendored at `vendor/kiorly-contracts`); `kiorly-ui-components` has no `@kiorly/*` runtime dependency on either. Order when several are releasing:

1. `kiorly-contracts` first (a contracts bump consumed by BC lands and is pinned before BC releases).
2. `kiorly-backend-components` second (pins the contracts version it was built with).
3. `kiorly-ui-components` independent; release any time, but before a product repo that consumes the new UI surface.
4. Product repos (Clinic, Marketplace, ...) last, pinning exact versions or SHAs.

Never release a consumer before the package it pins. A breaking (major) bump needs the migration note in the mailbox first.

## 4. Owners (release slot assignment and flipping RESERVED to RELEASED)

| package | repo | owner |
|---|---|---|
| @kiorly/platform, @kiorly/flag-snapshot | kiorly-backend-components | claude-coordinator (slot assignment); PR author merges own PR |
| @kiorly/contracts | kiorly-contracts | claude-coordinator |
| @kiorly/ui-components | kiorly-ui-components | claude-coordinator |

Owners are slot arbiters, not gatekeepers of content; reviews follow the normal risk rules.
