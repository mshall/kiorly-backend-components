import { createHash } from 'node:crypto';
import type { PayService } from '../pay/pay-public';
import { PAY_INGRESS_OWNER_ERROR, PAY_INGRESS_SIGNATURE_HEADERS, PayIngressOwnerError, type PayIngressLocalHandlers, type PayIngressWebhookInput } from './pay-ingress-owner-contract';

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

/** Only what the owner ingress path needs from the platform PayService: the real `handlePspWebhook` (verification + inbox accept) and the inbox hook (enabled + the real `accept`). */
export type PayIngressPayLike = {
  handlePspWebhook: (psp: string, rawBody: string, headers: Record<string, unknown>, query?: Record<string, unknown>) => Promise<unknown>;
  webhookInbox?: {
    enabled(): boolean;
    accept?: (psp: string, ev: PayIngressInboxEvent, rawBody: string) => Promise<{ status: string; inboxId?: string }>;
  };
};

/** L7 (q770h): signature headers the owner treats as signed material in addition to the fixed list; adapter-named headers that look like a signature count. */
const SIGNATURE_LIKE_HEADER_RE = /(?:signature|hmac|(?:^|-)sig(?:$|-))/;
const SIGNATURE_HEADER_SET = new Set<string>(PAY_INGRESS_SIGNATURE_HEADERS);
const QUERY_SIGNATURE_KEYS = new Set(['hmac', 'signature', 'sig']);

/** The verified signature material of a delivery: fixed-list signature headers in list order, then any other adapter-named signature-like header (sorted),
 * then query-carried signatures (Paymob `hmac`). Only the signature VALUES go into the key, never the raw body: a verified delivery's row key is a
 * per-signature value, so changing bytes the PSP did not sign cannot mint new IGNORED rows (M3, q770h). */
function signatureMaterial(headers: Record<string, string>, query: Record<string, string>): string {
  const entries: string[] = [];
  for (const name of PAY_INGRESS_SIGNATURE_HEADERS) {
    const v = headers[name];
    if (typeof v === 'string' && v.length > 0) entries.push(`${name}=${v}`);
  }
  for (const name of Object.keys(headers).sort()) {
    if (SIGNATURE_HEADER_SET.has(name) || !SIGNATURE_LIKE_HEADER_RE.test(name)) continue;
    const v = headers[name];
    if (typeof v === 'string' && v.length > 0) entries.push(`${name}=${v}`);
  }
  for (const name of Object.keys(query).sort()) {
    const v = query[name];
    if (QUERY_SIGNATURE_KEYS.has(name.toLowerCase()) && typeof v === 'string' && v.length > 0) entries.push(`q:${name}=${v}`);
  }
  return entries.join('\n');
}

/**
 * Dedupe key for an IGNORED delivery (M3, q770h): sha256 over the verified signature material, prefixed `sig:`. Falls back to `raw:` + the raw body only
 * when no signature material is present (a verified delivery always carries one; the fallback keeps the old fail-safe behaviour for custom verifiers).
 */
export function ignoredEventId(rawBody: string, headers: Record<string, string> = {}, query: Record<string, string> = {}): string {
  const material = signatureMaterial(headers, query);
  const input = material.length > 0 ? `sig:${material}` : `raw:${rawBody}`;
  return `ignored:${createHash('sha256').update(input, 'utf8').digest('hex')}`;
}

/**
 * Deterministic synthetic event for a VERIFIED-but-ignored delivery (M2, q770r; key M3/L5, q770h): a real adapter (Stripe, Kashier) verifies the signature
 * and then reports the event as unparsed (`verifiedButIgnored`), so the platform path returns IGNORED BEFORE the inbox and stores no row. The owner stores
 * it in the existing `PayWebhookInbox` through the real `accept` with an event id derived from the VERIFIED SIGNATURE MATERIAL (per-signature value; not
 * the raw body, so a partial-coverage signature such as Kashier's cannot mint one row per changed unsigned byte - one verified delivery is one row), no
 * pspRef (paymentRef null), and an unknown type, so the row is durably written in state IGNORED (never processed, never applied, encrypted at rest by
 * accept) and a redelivery dedupes on the same row. The runtime type `provider.ignored` is outside PSP_EVENT_TYPES on purpose: `accept` keeps unknown
 * types as IGNORED. Retention decision (M3): IGNORED rows stay durable for audit; the per-signature key bounds a verified delivery to one row. No purge or
 * cap is added in this owner-side slice; a platform-level cap/retention for IGNORED rows is a follow-up decision before real PSP use.
 */
export function ignoredInboxEvent(rawBody: string, headers: Record<string, string> = {}, query: Record<string, string> = {}): PayIngressInboxEvent {
  return { eventId: ignoredEventId(rawBody, headers, query), type: 'provider.ignored' as never, pspRef: undefined as never, amountMinor: 0, occurredAt: new Date().toISOString() };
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
        const stored = (await accept.call(inbox, input.psp, ignoredInboxEvent(input.rawBody, input.headers, input.query), input.rawBody)) as { status?: unknown; inboxId?: unknown } | undefined;
        if (stored && typeof stored === 'object' && typeof stored.inboxId === 'string' && stored.inboxId.length > 0) return { status: 'IGNORED', durable: true };
        if (stored && typeof stored === 'object' && stored.status === 'DUPLICATE') return { status: 'DUPLICATE', durable: true };
        throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the ignored PSP delivery was not durably stored by the owner inbox');
      }
      throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'the PSP delivery was not durably stored by the owner inbox');
    },
  };
}
