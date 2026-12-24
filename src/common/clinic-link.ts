/**
 * The Clinic link seen from shared code (service separation R3): the error types of the signed HTTP client and the port shared modules (Pay, commissions, markets)
 * use to talk to the Clinic. The kiorly module provides the adapter (KiorlyClient) under CLINIC_LINK; shared code imports no zone module.
 */
/** 4xx from Kiorly (a definitive answer). */
export class KiorlyHttpError extends Error {
  constructor(public readonly status: number, public readonly code: string | undefined, public readonly body: any) {
    super(`Kiorly ${status}${code ? ` ${code}` : ''}`);
  }
}
/** Network error, timeout, 5xx/429 or open circuit — outcome unknown or clinic system unavailable. */
export class KiorlyTransientError extends Error {
  constructor(
    message: string,
    public readonly kind: 'TIMEOUT' | 'NETWORK' | 'HTTP_5XX' | 'CIRCUIT_OPEN',
    public readonly status?: number,
    /** Additive (W172): the Clinic's machine code on a 5xx body (for example CLINIC_PAUSED, CLINIC_SYSTEM_BUSY) and its Retry-After in seconds, when sent. */
    public readonly code?: string,
    public readonly retryAfterSeconds?: number,
  ) {
    super(message);
  }
}


export interface ClinicLinkRequest { method: string; path: string; query?: Record<string, string | number | undefined>; body?: unknown; idempotencyKey?: string; clinicId?: string }
export type ClinicDepositBody = { amount: number; currency: string; paymentRef: string; paidAt?: string; tender?: { cardMinor?: number; patientCreditMinor?: number; sponsoredDiscountMinor?: number } };
export interface ClinicLinkPort {
  request<T = any>(r: ClinicLinkRequest): Promise<{ status: number; data: T }>;
  depositPaid(ref: string, body: ClinicDepositBody): Promise<any>;
  depositLinkPaid(token: string, body: ClinicDepositBody): Promise<any>;
  recordPayout(body: { payoutRef: string; clinicId: string; amount: number; currency: string; paidAt: string; depositPaymentRefs: string[]; commissionDeducted?: number }): Promise<any>;
  recordCommissionCollection(body: Record<string, unknown>, clinicId?: string): Promise<any>;
  recordCommissionRate(body: Record<string, unknown>): Promise<any>;
  referralLink(code: string): Promise<any>;
  referralLinks(q: { updatedSince?: string; limit?: number; cursor?: string }): Promise<any>;
  staffPhoneMatch(clinicId: string, hashes: readonly string[]): Promise<any>;
  syncReviews(body: Record<string, unknown>): Promise<{ status: number; data: { accepted?: number; rejected?: { reviewId: string; reason: string }[] } }>;
  upsertRecordShareConsents(kiorlyPatientId: string, consents: { scope: string; granted: boolean }[], clinicId?: string): Promise<any>;
}
export const CLINIC_LINK = Symbol('CLINIC_LINK');
