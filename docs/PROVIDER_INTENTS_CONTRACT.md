# Provider intents: the two transaction-bound provider calls (stage 3 of the provider removal)

Draft for the provider owner to confirm, written before code. Covers `PROVIDER_REGISTRY` and `partnerEnrolment.create`, which cannot be plain handle calls today because they take the CALLER's transaction (`db` / transaction delegates). A transaction cannot span two services, so the provider performs the write in its OWN transaction behind an idempotent intent; the marketplace sends the intent instead of a transaction client.

## Mechanism
- Transport, signature, replay protection, timeouts, breaker, flags: unchanged (docs/PROVIDER_PORTS_WIRE_CONTRACT.md). New exposure keys on the existing `service-handle-provider` port: `partnerEnrolment` and `providerRegistry`, commands only, strict (an unreachable provider is `503 OWNER_PORT_UNAVAILABLE`, never silently skipped).
- The caller NEVER sends a `db` argument. The client drops it from the wire; the provider binds its own Prisma client. A call that needs both a local write and a provider write follows "intent first": call the provider with a business idempotency key, then do the local transaction. A replay of the same key returns the stored answer, so a crash between the two steps is repaired by retrying the whole logical call. An intent whose local transaction later fails leaves a harmless, time-limited, revocable provider record (see enrolment below).
- Idempotency key = business key of the logical call (not a random id), so a retry from another process or after a restart replays: `enrol:<leadId>` / `enrol:<draftId>`, `registry:<op>:<entityId>:<requestId>` where `requestId` is the caller's own request id or the hash of the validated input.
- The executor's stored answer is kept for the key's lifetime; the enrolment answer carries a one-time secret (`code`), so its stored copy must expire with the code (`ttlHours`) and be excluded from logs.

## Intent 1: `partnerEnrolment.create`
- Input: `{ actor: string, kind: 'CLINIC'|'NURSE'|'PHARMACY'|'LAB'|'RADIOLOGY'|'DENTAL', label: string(2..120), orgRef?: string, ttlHours?: number(1..max) }` (the same validation as `PartnerEnrolmentService.create`).
- Result: the service's own result: `{ id, kind, orgRef, label, status, expiresAt, createdBy, revokedBy, revokedAt, usedAt, connectionId, createdAt, code, shownOnce: true }`. Dates cross wire-encoded.
- Errors (definitive 4xx, stored): `400 INVALID_KIND | LABEL_REQUIRED | INVALID_ORG_REF | INVALID_TTL`.
- Marketplace callers: lead reveal and lead onboarding (`LeadOnboardingService`). Audit row is written by the provider in the same provider transaction as the enrolment row (as today).

## Intent 2: `providerRegistry`
Reads move to the read handle (no key): `check({ practitionerId, facilityId, procedureId|null, market }, at)`, `affiliationsFor(facilityId)`, and `assertEligible({ accountSub, facilityId, procedureId|null, market }, at)` WITHOUT the `db` argument. Consequence to accept explicitly: eligibility is read just before the caller's own transaction instead of inside it; a revocation landing in that window is possible and is already possible between a UI check and submit today. Surgical-care keeps its own write-time checks.
Commands (strict, business key as above): `registerPractitioner`, `registerFacility`, `setStatus`, `requestAffiliation`, `decideAffiliation`, `grantPrivilege`, `endAffiliation`, and `linkAccount({ practitionerId, accountSub }) -> boolean` (used by the shared claims flow; it also runs without `db`, in the provider's transaction). Input is each method's existing DTO plus `actor` (the `AuthUser` subset: `sub`, `roles`); results are the existing results; errors are the existing typed 4xx.

## Open points for the provider owner
1. Confirm "intent first, then local transaction" for enrolment, or propose the outbox shape instead.
2. Confirm where the stored enrolment answer lives and how it expires with `ttlHours`.
3. Confirm `AuthUser` can be reduced to `{ sub, roles }` for the registry commands, or name the extra fields the provider needs.
