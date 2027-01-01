import type { PspEvent, PspStatus } from '../common/providers/vendors/psp-event';
import type { CheckoutAction } from '@kiorly/pay-contract';
import type { PspName } from './psp-config';

/** The vendor-neutral event every adapter produces (see common/providers/vendors/psp-event.ts). */
export type PspWebhookEvent = PspEvent;
export type { PspStatus };

export type { CheckoutAction };
export interface PspCheckoutInput { /** WS2: where the payer is (an app may get a native SDK action instead of a redirect) and the method family asked for. */ channel?: 'web' | 'ios' | 'android' | 'pos'; methodFamily?: string; paymentId: string; amountMinor: number; currency: string; captureMode?: 'AUTO' | 'MANUAL'; threeDsMode?: 'REQUIRED' | 'PREFERRED' | 'OFF'; /** Payment rail; `wallet` makes the PSP use its wallet integration of `method` (Paymob wallet integrations, config only). */ rail?: 'card' | 'wallet'; method?: string; /** Fractional digits of the currency minor unit (EGP 2). */ decimals?: number }
export interface PspCapabilities { capture: boolean; void: boolean; status: boolean; partialRefund: boolean; /** The PSP shows a hosted page where the card is typed (cards never touch Kiorly). */ hostedCheckout: boolean; /** The PSP reports card facts (brand, last4, 3DS, fingerprint). */ cardFacts: boolean }
export const NO_CAPS: PspCapabilities = { capture: false, void: false, status: false, partialRefund: false, hostedCheckout: true, cardFacts: false };

export interface PspAdapter {
  name: PspName;
  capabilities?: PspCapabilities;
  /** `action`: the standard checkout action when the rail is not a plain redirect (mandate section 24; contract CheckoutAction). Absent = redirect to `checkoutUrl`. */
  createCheckout(i: PspCheckoutInput): Promise<{ pspRef: string; checkoutUrl: string; action?: CheckoutAction }>;
  /** `query` carries vendor signatures that travel in the URL (Paymob `hmac`). */
  verifyWebhook(rawBody: string, headers: Record<string, unknown>, query?: Record<string, unknown>): PspWebhookEvent | null;
  /** A webhook whose signature is VALID but whose event type needs no action (Stripe sends many): the receiver answers 200 instead of an error so the vendor does not retry or disable the endpoint. */
  verifiedButIgnored?(rawBody: string, headers: Record<string, unknown>, query?: Record<string, unknown>): boolean;
  /** Q-770 M3: the exact content the signature verified for a verified-but-ignored delivery — the raw body when the signature covers the whole body (Stripe), or the canonical
   * signed string for a partial-coverage adapter (Kashier). MUST return null when the delivery is not verified. Omit (or return null) only when the signature covers the whole
   * raw body: the owner then keys the IGNORED audit row on the raw body. A partial-coverage adapter MUST implement this, or unsigned bytes could mint rows. */
  verifiedIgnoredContent?(rawBody: string, headers: Record<string, unknown>, query?: Record<string, unknown>): string | null;
  /** `priorRefundedMinor`: what the PSP has already refunded for this payment before this refund (lets a retry detect that the refund already happened instead of refunding twice). */
  refund(i: { pspRef: string; refundId: string; amountMinor: number; priorRefundedMinor?: number }): Promise<{ pspRefundRef: string }>;
  /** Manual capture mode: capture an authorised payment (full amount or less). */
  capture?(i: { pspRef: string; paymentId: string; amountMinor: number }): Promise<{ pspCaptureRef: string }>;
  /** Cancel an authorised, uncaptured payment. */
  void?(i: { pspRef: string; paymentId: string }): Promise<{ pspVoidRef: string }>;
  /** Polling fallback: the PSP's own view of the payment. */
  status?(i: { pspRef: string; paymentId: string }): Promise<PspStatus>;
  /** WS2 (G4): charge a provider token (saved method). CIT = the payer is present; MIT = merchant-initiated (renewal, commission), only with recorded consent. A token belongs to ONE provider account. */
  chargeToken?(i: { paymentId: string; tokenRef: string; amountMinor: number; currency: string; initiator: 'CIT' | 'MIT'; idempotencyKey: string }): Promise<{ pspRef: string; state: 'CAPTURED' | 'AUTHORIZED' | 'PENDING' }>;
}

