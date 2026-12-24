# Media purge (shared capability, reg-ps-b06-1)

One implementation for every product (Dental, Clinic, Nursing, Provider Sites, future Aesthetics). Design, IAM policy, cost estimate, state machine and test plan: Clinic `_docs/architecture-hardening/AH-PS-B06_MEDIA_PURGE_DESIGN_2026-12-25.md`.

Code: `src/media-purge/` (barrel `media-purge-public.ts`). Cloud neutral: `CdnPurgeAdapter` has a CloudFront distribution-tenant adapter (injected sender, only `CreateInvalidationForDistributionTenant` and `GetInvalidationForDistributionTenant`) and a Huawei Cloud CDN stub that can never confirm.

## How a product uses it
1. Implement `RevocationLedger` (the same store the media gateway reads), `OriginAccessRevoker`, `MediaInventory`, `TenantDirectory`, `RetrievalProbe`, and a `PurgeJobStore` that passes the contract in the spec.
2. On withdrawal call `MediaPurgeService.withdraw(...)`. It commits the revocation before any CDN work; a CDN outage cannot delay or undo it.
3. Run `PurgeWorker.runOnce()` from a dedicated worker with the isolated IAM role (module `infra/tofu/modules/aws/media-purge-worker` in the Clinic repo). The product runtime holds no CloudFront rights.
4. Publishers, snapshot builders and renderers call `assertPublishable(ledger, refs)` for every media reference. A withdrawn asset is never republished; a stale snapshot that lists one is refused; an unreachable ledger fails closed.

Safety rules: a job is `CONFIRMED` only after the CDN reports every invalidation completed and `probeStreak` consecutive retrieval checks are denied; a probe error is not a denial; failures end in `DEAD_LETTER` with the asset still revoked; the tenant-wide `/*` fallback runs at most once, never by default, only on CDN tenants the product tenant owns now.

Status: FIXTURE_TESTED offline (fake CDN, fake clock, simulated edge). Not wired to any product, not deployed, no real CDN timing measured. Entry-point wiring (`groups.json`, `package.json` exports) is a separate additive slice.
