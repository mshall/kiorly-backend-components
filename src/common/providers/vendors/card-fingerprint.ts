/**
 * Re-export (Kiorly Pay WS2, mandate section 7, G2): the card-fingerprint wire format has ONE home since @kiorly/pay-contract 1.0.0 (`/psp-vendors`, moved there verbatim from this file).
 * Change it in kiorly-pay-contract, never here.
 */
export { cardFingerprint, last4Of } from '@kiorly/pay-contract/psp-vendors';
export type { CardFingerprint } from '@kiorly/pay-contract/psp-vendors';
