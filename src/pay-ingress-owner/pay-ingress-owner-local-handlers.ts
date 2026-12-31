import type { PayService } from '../pay/pay-public';
import { PAY_INGRESS_OWNER_ERROR, PayIngressOwnerError, type PayIngressLocalHandlers, type PayIngressWebhookInput } from './pay-ingress-owner-contract';

export type { PayIngressLocalHandler, PayIngressLocalHandlers, PayIngressWebhookInput } from './pay-ingress-owner-contract';

export const PAY_INGRESS_OWNER_LOCAL_HANDLERS = Symbol('PAY_INGRESS_OWNER_LOCAL_HANDLERS');

/** Only what the owner ingress path needs from the platform PayService: the real `handlePspWebhook` (verification + inbox accept) and the inbox hook. */
export type PayIngressPayLike = {
  handlePspWebhook: (psp: string, rawBody: string, headers: Record<string, unknown>, query?: Record<string, unknown>) => Promise<unknown>;
  webhookInbox?: { enabled(): boolean };
};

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
      throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the PSP delivery was not durably stored by the owner inbox');
    },
  };
}
