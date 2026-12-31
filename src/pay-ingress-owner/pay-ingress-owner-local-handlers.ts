import { createHash } from 'node:crypto';
import type { PayService } from '../pay/pay-public';
import { PAY_INGRESS_OWNER_ERROR, PayIngressOwnerError, type PayIngressLocalHandlers, type PayIngressWebhookInput } from './pay-ingress-owner-contract';

export type { PayIngressLocalHandler, PayIngressLocalHandlers, PayIngressWebhookInput } from './pay-ingress-owner-contract';

export const PAY_INGRESS_OWNER_LOCAL_HANDLERS = Symbol('PAY_INGRESS_OWNER_LOCAL_HANDLERS');

/**
 * Minimal structural event for the platform inbox `accept`: the fields `PayWebhookInboxService.accept` reads. `type` is `never` only so this module never
 * imports Pay internals (the module-facades boundary gate): a `PspWebhookEvent['type']` is assignable to `never`'s place contravariantly, keeping the real
 * `PayService.webhookInbox.accept` structurally assignable; at runtime the value is an unknown type string outside PSP_EVENT_TYPES.
 */
export interface PayIngressInboxEvent {
  eventId: string;
  type: never;
  pspRef: string;
  amountMinor: number;
  occurredAt: string;
}

/** Only what the owner ingress path needs from the platform PayService: the real `handlePspWebhook` (verification + inbox accept) and the inbox hook (enabled + the real `accept`). */
export type PayIngressPayLike = {
  handlePspWebhook: (psp: string, rawBody: string, headers: Record<string, unknown>, query?: Record<string, unknown>) => Promise<unknown>;
  webhookInbox?: {
    enabled(): boolean;
    accept?: (psp: string, ev: PayIngressInboxEvent, rawBody: string) => Promise<{ status: string; inboxId?: string }>;
  };
};

/**
 * Deterministic synthetic event for a VERIFIED-but-ignored delivery (M2, q770r): a real adapter (Stripe) verifies the signature and then reports the event
 * as unparsed (`verifiedButIgnored`), so the platform path returns IGNORED BEFORE the inbox and stores no row. The owner stores it in the existing
 * `PayWebhookInbox` through the real `accept` with an event id derived from the raw body hash (unique per (psp, body)) and an unknown type, so the row is
 * durably written in state IGNORED (never processed, never applied, encrypted at rest by accept) and a redelivery dedupes on the same row. The runtime type
 * `provider.ignored` is outside PSP_EVENT_TYPES on purpose: `accept` keeps unknown types as IGNORED.
 */
export function ignoredInboxEvent(rawBody: string): PayIngressInboxEvent {
  const digest = createHash('sha256').update(rawBody, 'utf8').digest('hex');
  return { eventId: `ignored:${digest}`, type: 'provider.ignored' as never, pspRef: '', amountMinor: 0, occurredAt: new Date().toISOString() };
}

/**
 * Positional adapter over the owner's REAL local services: `PayService.handlePspWebhook` verifies the PSP signature against the owner's PspSetting (or the
 * configured vendor adapter) and, while `KX_PAY_WEBHOOK_INBOX=true`, writes the durable `PayWebhookInbox` row before returning. There is no fake
 * verification and no local fallback here.
 *
 * Durable proof: the inbox `accept` result carries the created row id (`inboxId`) for a new row (PROCESSED/ACCEPTED/IGNORED), and `DUPLICATE` is the
 * existing unique `(psp, eventId)` row (P2002) of the first delivery. Anything else - the inbox off, the inbox hook not mounted, the platform's
 * `verifiedButIgnored` early return, or a fake/older result without a row - is NOT durably stored and fails closed with the fixed 503; the caller then
 * never receives `durable: true` and the PSP retries instead of getting a 2xx for a row that does not exist.
 */
export function buildPayIngressLocalHandlers(deps: { pay: PayIngressPayLike }): PayIngressLocalHandlers {
  return {
    acceptPspWebhook: async (input: PayIngressWebhookInput) => {
      const inbox = deps.pay.webhookInbox;
      if (!inbox || inbox.enabled() !== true) throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the durable PSP inbox is off on this owner');
      const res = (await deps.pay.handlePspWebhook(input.psp, input.rawBody, input.headers, input.query)) as { status?: unknown; inboxId?: unknown } | undefined;
      if (res && typeof res === 'object' && typeof res.inboxId === 'string' && res.inboxId.length > 0) return { status: res.status, durable: true };
      if (res && typeof res === 'object' && res.status === 'DUPLICATE') return { status: 'DUPLICATE', durable: true }; // the first delivery's unique row exists
      if (res && typeof res === 'object' && res.status === 'IGNORED') {
        // M2 (q770r): verified-but-ignored signed events return IGNORED before the inbox and store no row. Give the owner a durable IGNORED row through
        // the real inbox accept (deterministic synthetic event id from the raw body hash) and ack durable: a 503 would be retried by the PSP and count
        // against the caller's per-port circuit breaker. A forged unparsed delivery never reaches here (signature refused with 400 above).
        const accept = inbox.accept;
        if (typeof accept !== 'function') throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the durable PSP inbox cannot store an ignored delivery');
        const stored = (await accept.call(inbox, input.psp, ignoredInboxEvent(input.rawBody), input.rawBody)) as { status?: unknown; inboxId?: unknown } | undefined;
        if (stored && typeof stored === 'object' && typeof stored.inboxId === 'string' && stored.inboxId.length > 0) return { status: 'IGNORED', durable: true };
        if (stored && typeof stored === 'object' && stored.status === 'DUPLICATE') return { status: 'DUPLICATE', durable: true };
        throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the ignored PSP delivery was not durably stored by the owner inbox');
      }
      throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the PSP delivery was not durably stored by the owner inbox');
    },
  };
}
