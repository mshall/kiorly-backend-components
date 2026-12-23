import { HttpException } from '@nestjs/common';
import { ProviderError } from '../common/providers/http';
import { RealModeNotApprovedError } from '../common/providers/mode-guard';
import { PspCircuitOpenError } from './psp-breaker';

/**
 * Kiorly Pay WS2, mandate section 15: what a failed provider call or event means for money. Names match WS1's `@kiorly/pay-contract` 1.0.0 failure classes, so this file becomes a re-export
 * once WS1 publishes `classifyFailure`.
 *
 *  - DEFINITIVE: the provider refused the request before acting (bad request, bad credentials). Nothing happened at the provider.
 *  - RETRYABLE: the provider asked us to come back (rate limit). Nothing happened. Decision (W65, safety rule "failover only when provably not submitted AND the class is approved for it"):
 *    the same provider with the same idempotency key is the only automatic follow-up; failover on RETRYABLE needs an explicit approved failover policy entry that lists the class, never the default.
 *    This is also what `@kiorly/pay-contract` FAILURE_POLICY says; failure-class-parity.unit.spec.ts keeps the two equal.
 *  - UNKNOWN: the request may have reached the provider (timeout, connection reset, 5xx, unreadable 2xx). Something MAY have happened: never try another provider, never retry blindly;
 *    ask the ORIGINAL provider (status inquiry), wait for its verified webhook, or reconcile.
 *  - PENDING: the provider accepted it and will confirm asynchronously.
 *  - CUSTOMER_CANCEL, AUTH_REQUIRED: the payer's action.
 *  - PROVIDER_UNAVAILABLE: we did not send the request (breaker open, provider suspended). Nothing happened.
 *  - BUSINESS_REJECTION: a decision (declined, amount mismatch, not approved for real mode). Retrying elsewhere would only repeat or bypass the decision.
 */
export const FAILURE_CLASSES = ['DEFINITIVE', 'RETRYABLE', 'UNKNOWN', 'PENDING', 'CUSTOMER_CANCEL', 'AUTH_REQUIRED', 'PROVIDER_UNAVAILABLE', 'BUSINESS_REJECTION'] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

export interface FailureVerdict {
  failureClass: FailureClass;
  /** The provider may have acted on the request (money may have moved). */
  providerMayHaveActed: boolean;
  /** Another provider may be tried for the same payment. False whenever the provider may have acted, and for business decisions. */
  failoverAllowed: boolean;
  /** The SAME operation may be sent again to the SAME provider (only with the same idempotency key, and only for codes the adapter declares safe). */
  sameProviderRetryAllowed: boolean;
  code: string;
}

const v = (failureClass: FailureClass, code: string, acted: boolean, failover: boolean, retry: boolean): FailureVerdict => ({ failureClass, code, providerMayHaveActed: acted, failoverAllowed: failover && !acted, sameProviderRetryAllowed: retry });

export function classifyFailure(e: unknown): FailureVerdict {
  if (e instanceof PspCircuitOpenError) return v('PROVIDER_UNAVAILABLE', e.code, false, true, false);
  if (e instanceof RealModeNotApprovedError) return v('BUSINESS_REJECTION', e.code, false, false, false);
  if (e instanceof ProviderError) {
    switch (e.code) {
      case 'RATE_LIMITED': return v('RETRYABLE', e.code, false, false, true); // W65 decision: RETRYABLE retries the SAME provider with the SAME key and never fails over (contract FAILURE_POLICY); parity-tested
      case 'UNAUTHORIZED': case 'INVALID_REQUEST': return v('DEFINITIVE', e.code, false, true, false);
      case 'REJECTED': return v('BUSINESS_REJECTION', e.code, false, false, false);
      case 'TIMEOUT': case 'NETWORK': case 'PROVIDER_UNAVAILABLE': case 'BAD_RESPONSE': default: return v('UNKNOWN', e.code, true, false, false);
    }
  }
  if (e instanceof HttpException) {
    const st = e.getStatus(); const code = String((e.getResponse() as { code?: string })?.code ?? `HTTP_${st}`);
    if (st === 404) return v('RETRYABLE', code, false, false, true); // our own state is not there yet (an event that overtook the row it belongs to)
    if (st === 503 || st === 429) return v('RETRYABLE', code, false, false, true);
    if (st >= 400 && st < 500) return v('BUSINESS_REJECTION', code, false, false, false);
  }
  const code = (e as { code?: string })?.code;
  return v('UNKNOWN', typeof code === 'string' && code ? code : 'UNEXPECTED', true, false, false);
}

/** Back-off for the webhook inbox retries: 30 s, 1 min, 2 min ... capped at 1 h. */
export const inboxBackoffMs = (attempt: number) => Math.min(3600_000, 30_000 * 2 ** Math.max(0, attempt - 1));
