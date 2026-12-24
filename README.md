# kiorly-backend-components

Shared backend components for every Kiorly service: platform-core, pay, comms, identity, auth, flags, outbox, ports, test kit. One copy at runtime, one version.

## Rule (founder, 20 Dec 2026, platform-wide)
Anything needed in more than one place is written **once here** and consumed by a pinned version or SHA. No copies, no generated copies as a target state, no per-repo re-implementation. Before writing new code in a product repo, search here and the other Kiorly repos; if it exists, use it; if it should exist, add it here.

## Principles
- **Extensible by design:** small stable core, documented extension points, additive changes. A product that needs more flexibility extends through an extension point; it never forks or copies.
- **Scalable:** semver (breaking change = major), changelog, deprecation window for removals inside the package API, public API limited to the exports map.
- **Quality gates in CI:** typecheck, unit tests, public-API check, naming gate (Kiorly names only), gitleaks, no duplicate of any file in a consumer.
- **Public repository:** no secrets, no real data, no licensed third-party assets (licensed templates live in the private kiorly-premium-components repo), no private findings.

## Status
`@kiorly/platform` 0.2.0 holds the SHARED zone of the Kiorly API (962 files moved from the marketplace at one pinned commit, see `moved.json`). Build and prove locally: `npm run setup`, `npm run typecheck`, `npm run test:unit`, `node tools/pack-vendor.mjs`, `DATABASE_URL=... node tools/boot-proof.mjs`. How to extend: `docs/EXTENDING.md`.

Since 0.2.0: `@kiorly/platform/flag-snapshot`, the shared signed flag snapshot consumer (`docs/FLAG_SNAPSHOT_CONSUMER.md`).

Scope: backend code needed by more than one service. Service-specific code stays in its own service repo. Contracts stay in kiorly-contracts.

## Contributing
See CONTRIBUTING.md.
