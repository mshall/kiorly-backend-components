/**
 * Re-export (Kiorly Pay WS2, mandate section 7, G2): the psp-event wire format has ONE home since @kiorly/pay-contract 1.0.0 (`/psp-vendors`, moved there verbatim from this file).
 * Change it in kiorly-pay-contract, never here.
 */
export { PSP_EVENT_TYPES } from '@kiorly/pay-contract/psp-vendors';
export type { PspEventType, PspCardFacts, PspEvent, PspPaymentState, PspStatus } from '@kiorly/pay-contract/psp-vendors';
