/**
 * Marketplace-owned public review reads the Provider consumes instead of reading the marketplace's Review table (provider handle-reads wave 2; contract
 * `reviews.public-summary.v1`, `@kiorly/contracts` 2.2.0, openapi/kiorly-reviews-public.v1.openapi.json). Shapes are declared structurally here so the platform package does not
 * depend on an unreleased contracts version; the marketplace implementation and the contract tests keep the two aligned.
 */
export interface ReviewsPublicSummaryInput { providerIds: string[]; excludeSub?: string; recentLimit?: number }
export interface ReviewsPublicRatingSummary { providerId: string; count: number; ratingSum: number; average: number }
export interface ReviewsPublicRecent { providerId: string; rating: number; text: string; authorLabel: string | null; createdAt: string; reply: string | null }
export interface ReviewsPublicSummaryAnswer { items: ReviewsPublicRatingSummary[]; recent: ReviewsPublicRecent[]; asOf: string }
export interface ReviewsPublicOrgFeedbackInput { providerType: string; orgRef: string; limit?: number }
export interface ReviewsPublicOrgFeedbackRow { feedbackId: string; rating: number; text: string | null; authorLabel: string | null; createdAt: string }
export interface ReviewsPublicOrgFeedbackAnswer { items: ReviewsPublicOrgFeedbackRow[]; asOf: string }

/** Both methods are reads and return public data only (never the reviewer's account, booking or moderation state). */
export interface ReviewsPublicPort {
  publicSummary(input: ReviewsPublicSummaryInput): Promise<ReviewsPublicSummaryAnswer>;
  orgFeedback(input: ReviewsPublicOrgFeedbackInput): Promise<ReviewsPublicOrgFeedbackAnswer>;
}

declare module './service-handles' {
  interface ServiceHandles {
    /** Served by the marketplace (it owns the patient feedback rows); read by the provider practitioner profile and dental site. Fail closed: an unreachable marketplace is a typed 503 and the caller shows no reviews. */
    reviewsPublic: ReviewsPublicPort;
  }
}
