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
`@kiorly/platform` 0.3.1 holds the SHARED zone of the Kiorly API (962 files moved from the marketplace at one pinned commit, see `moved.json`). Build and prove locally: `npm run setup`, `npm run typecheck`, `npm run test:unit`, `node tools/pack-vendor.mjs`, `DATABASE_URL=... node tools/boot-proof.mjs`. How to extend: `docs/EXTENDING.md`.

Since 0.2.0: `@kiorly/platform/flag-snapshot`, the shared signed flag snapshot consumer (`docs/FLAG_SNAPSHOT_CONSUMER.md`). Since 0.3.0: its SLIM PACK `@kiorly/flag-snapshot` (`npm run pack:slim`): the same source compiled on its own, peer `@kiorly/contracts` only, no Nest or Prisma, so a consumer outside the Nest services does not build the whole platform.

Scope: backend code needed by more than one service. Service-specific code stays in its own service repo. Contracts stay in kiorly-contracts.

## Dependency notes (W201, 25 Dec 2026)
- `npm audit` is clean (0 vulnerabilities). Four advisories (high) and the moderate ones came from exact pins inside dev tooling that has no fixed release yet; they are closed with `overrides` in `package.json` (`effect` under `prisma`, `mysql2` under `prisma`, `minimatch` and `glob` under `jest`/`ts-jest`/`babel-plugin-istanbul`). Dev tooling only: nothing is shipped in the package. Drop an override as soon as its parent releases a fixed pin.
- Prisma stays on the 7 line (`prisma`, `@prisma/client`, `@prisma/adapter-pg` 7.10.1, the latest 7.x). `prisma@8.0.1` is a different ORM generation: it has no `prisma generate` and no stable `@prisma/client` 8 exists, so the per-service client (`tools/gen-prisma-client.mjs`) cannot be produced with it. Moving the fleet is a separate decision (tracked by the dependency lead).
- TypeScript stays on 6.0.3 (latest 6.x). `typescript@7.1.2` is blocked by `@nestjs/cli` (`typescript ~6.0.2`) and `ts-jest` (`typescript <7`).
- `fast-check` is on 5.x.

Since the Pay owner port minor (0.32.0): `@kiorly/platform/pay-owner-port`, `PayOwnerPort` for a service whose database does not own the Pay ledger (`docs/PAY_OWNER_PORT.md`).

Since the comms owner port (0.38.1): `@kiorly/platform/comms-owner-port`, `CommsOwnerPort` for a service whose database does not hold `Message` and `NotificationPreference` (`docs/COMMS_OWNER_PORT.md`).

Since the wallet issuance minor: `@kiorly/platform/wallet-issuance`, the wallet pass issuance core with a fake adapter only (`docs/WALLET_ISSUANCE.md`).

## Contributing
See CONTRIBUTING.md.

Since 0.25.0: `@kiorly/platform/accounting-period`, the Pay period adapter (`docs/ACCOUNTING_PERIOD.md`).

Since 0.11.0: `@kiorly/platform/share-token`, the secure-sharing token capability (`docs/SHARE_TOKEN.md`).

Since 0.12.0: `@kiorly/platform/sync-contract`, the server half of the offline sync contract (`docs/SYNC_CONTRACT.md`).

Since 0.22.0: `@kiorly/platform/pay/recovery/recovery-public`, the Kiorly Pay recovery and holds posting layer (`docs/PAY_RECOVERY_LEDGER.md`).

Since 0.24.0: the generic country policy store and its Pay registry adapter on policy-governance core 1.2.0 (`src/country-policy`, `src/pay/policy`).
