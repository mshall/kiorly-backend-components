/** A review about to be written: who, and which provider it is about. */
export interface ReviewGuardRequest { sub: string; providerType: string; providerRef: string }
/** The review-integrity check as a db-free handle. It resolves when the review may proceed and throws the owner's 403 SELF_REVIEW otherwise. */
export interface ReviewGuardPort { check(r: ReviewGuardRequest): Promise<void> }

declare module './service-handles' {
  interface ServiceHandles {
    /** Served by the provider (it owns the practitioner links, affiliations and relationships); asked by the marketplace feedback service before a review is accepted. Fail closed: an unreachable provider is a typed 503 and the review is refused. */
    reviewGuard: ReviewGuardPort;
  }
}
