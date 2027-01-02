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
  /** L5 (q770h): the synthetic ignored event passes NO pspRef (typed `never`, like `type`, so the object stays structurally assignable to PspWebhookEvent);
   * the real inbox stores `paymentRef: ev.paymentId ?? ev.pspRef ?? null`, i.e. null for an ignored delivery that carries no payment. */
  pspRef: never;
  amountMinor: number;
  occurredAt: string;
}

/** Only what the owner ingress path needs from the platform PayService: the real `handlePspWebhook` (verification + inbox accept; its optional in-process `onVerifiedIgnored` callback carries the adapter-verified content, never the public result) and the inbox hook (enabled + the real `accept`). */
export type PayIngressPayLike = {
  handlePspWebhook: (
    psp: string, rawBody: string, headers: Record<string, unknown>, query?: Record<string, unknown>,
    onVerifiedIgnored?: (verifiedContent: string | null) => void,
  ) => Promise<unknown>;
  webhookInbox?: {
    enabled(): boolean;
    accept?: (psp: string, ev: PayIngressInboxEvent, rawBody: string) => Promise<{ status: string; inboxId?: string }>;
  };
};

/**
 * Q-770 M3 (q770f fix): dedupe key for an IGNORED delivery = sha256 of the content the ADAPTER ACTUALLY VERIFIED (per-signature content, never header text or unverified
 * headers/query). Whole-body signatures (Stripe) return the raw body -> one row per delivery, as at the parent head (M3-R); a partial-coverage adapter (Kashier) returns its
 * canonical signed string, so unsigned bytes cannot mint rows. When the adapter supplies no verified content (or it is null) the raw body is the fallback: safe only for
 * adapters whose signature covers the whole body — a partial-coverage adapter MUST implement `verifiedIgnoredContent` on its PspAdapter (recorded here and in psp-types.ts).
 * Decision on N1 (recorded): for a partial-coverage adapter, two different ignored events that share the same SIGNED values collapse to one audit row (the second is DUPLICATE);
 * the unsigned difference is not trusted and is deliberately not kept as its own row.
 * L1 (q285): the `psp` component of the row key is a validated provider name — `PayService.handlePspWebhook` refuses a `psp` that is neither a platform PSP name nor a
 * control-plane provider with a webhook adapter — so the key is one verified delivery against a trusted provider, not an arbitrary sender-chosen name.
 */
export function ignoredEventId(verifiedContent: string | null | undefined, rawBody: string): string {
  const input = typeof verifiedContent === 'string' && verifiedContent.length > 0 ? verifiedContent : rawBody;
  return `ignored:${createHash('sha256').update(input, 'utf8').digest('hex')}`;
}

/**
 * Deterministic synthetic event for a VERIFIED-but-ignored delivery (M2, q770r; key M3/L5, q770h/q770f): a real adapter (Stripe, Kashier) verifies the signature and then
 * reports the event as unparsed (`verifiedButIgnored`), so the platform path returns `{ status: 'IGNORED' }` BEFORE the inbox and stores no row. The owner stores it in the existing
 * `PayWebhookInbox` through the real `accept` with an event id derived from the VERIFIED SIGNATURE CONTENT the adapter reports (`PspAdapter.verifiedIgnoredContent`), handed to
 * this handler in-process through `handlePspWebhook`'s optional `onVerifiedIgnored` callback — never in the public `{ status }` result (raw body for whole-body signatures,
 * canonical signed string for partial coverage) —, no pspRef (paymentRef null), and an unknown type, so the row is durably written in state IGNORED
 * (never processed, never applied, encrypted at rest by accept) and a redelivery of the same signed content dedupes on the same row. The runtime type `provider.ignored`
 * is outside PSP_EVENT_TYPES on purpose: `accept` keeps unknown types as IGNORED. Retention decision (M3): IGNORED rows stay durable for audit; the per-signed-content key
 * bounds a verified delivery to one row. No purge or cap is added in this owner-side slice; a platform-level cap/retention for IGNORED rows is a follow-up decision before real PSP use.
 */
export function ignoredInboxEvent(rawBody: string, verifiedContent: string | null | undefined = null): PayIngressInboxEvent {
  return { eventId: ignoredEventId(verifiedContent, rawBody), type: 'provider.ignored' as never, pspRef: undefined as never, amountMinor: 0, occurredAt: new Date().toISOString() };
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
      let ignoredContent: string | null = null;
      const res = (await deps.pay.handlePspWebhook(input.psp, input.rawBody, input.headers, input.query, (verifiedContent) => {
        ignoredContent = typeof verifiedContent === 'string' ? verifiedContent : null;
      })) as { status?: unknown; inboxId?: unknown } | undefined;
      if (res && typeof res === 'object' && typeof res.inboxId === 'string' && res.inboxId.length > 0) return { status: res.status, durable: true };
      if (res && typeof res === 'object' && res.status === 'DUPLICATE') return { status: 'DUPLICATE', durable: true }; // the first delivery's unique row exists
      if (res && typeof res === 'object' && res.status === 'IGNORED') {
        // M2 (q770r) + M3/L5 (q770f) + E1 (q770g): verified-but-ignored signed events return `{ status: 'IGNORED' }` before the inbox and store no row. The adapter-verified
        // content arrives ONLY through the in-process `onVerifiedIgnored` callback above (never in the public result) and gives the owner a durable IGNORED row through
        // the real inbox accept, keyed on that content. Ack durable: a 503 would be retried by the PSP and count against the caller's per-port circuit breaker. A forged
        // unparsed delivery never reaches here (signature refused with 400 above).
        const accept = inbox.accept;
        if (typeof accept !== 'function') throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the durable PSP inbox cannot store an ignored delivery');
        const stored = (await accept.call(inbox, input.psp, ignoredInboxEvent(input.rawBody, ignoredContent), input.rawBody)) as { status?: unknown; inboxId?: unknown } | undefined;
        if (stored && typeof stored === 'object' && typeof stored.inboxId === 'string' && stored.inboxId.length > 0) return { status: 'IGNORED', durable: true };
        if (stored && typeof stored === 'object' && stored.status === 'DUPLICATE') return { status: 'DUPLICATE', durable: true };
        throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the ignored PSP delivery was not durably stored by the owner inbox');
      }
      throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the PSP delivery was not durably stored by the owner inbox');
    },
  };
}
