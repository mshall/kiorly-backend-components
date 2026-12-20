import type { PspAdapter, PspCheckoutInput } from './psp-types';

/**
 * Threat 6 (PAY_THREAT_MODEL.md): no medical data reaches a payment provider.
 *
 * Kiorly never sends a diagnosis, a prescription, clinical text or patient identity to a PSP. Two allow-lists enforce this:
 *  1. PORT allow-list: the ONLY fields an adapter may receive, per operation (`PROVIDER_PORT_FIELDS`). Every adapter the platform builds is wrapped by `providerBound()`. A field outside
 *     the list, or a value that is not an opaque reference, an amount, a currency or an enumerated code, is refused before any adapter code runs (PROVIDER_FIELD_NOT_ALLOWED).
 *     Product-supplied free text (intent metadata, subject, refund reason, return URL, customer refs) therefore has no path to a provider.
 *  2. WIRE allow-list: the ONLY body, form and query keys each vendor request may carry (`PROVIDER_WIRE_FIELDS`), and the fixed texts its name or description fields may hold
 *     (`PROVIDER_FIXED_TEXT`). `provider-bound.unit.spec.ts` drives every adapter in CI through a recording transport with clinical sentinels planted in every input and checks both lists.
 * Adding an adapter without wire fixtures fails that test (coverage check over the registry).
 */
export type ProviderOperation = 'createCheckout' | 'refund' | 'capture' | 'void' | 'status' | 'chargeToken';

/** An opaque reference: our ids, the provider's refs, idempotency keys. No spaces, so no sentence or clinical text fits. */
const OPAQUE = /^[A-Za-z0-9_:.\-]{1,160}$/;
const CURRENCY = /^[A-Z]{3}$/;
const INT = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const oneOf = (...xs: string[]) => (v: unknown) => typeof v === 'string' && xs.includes(v);
const opaque = (v: unknown) => typeof v === 'string' && OPAQUE.test(v);
/** A provider reference may be empty (an inquiry before the provider answered with one); never free text. */
const ref = (v: unknown) => v === '' || opaque(v);

type Check = (v: unknown) => boolean;
export const PROVIDER_PORT_FIELDS: Record<ProviderOperation, Record<string, Check>> = {
  createCheckout: {
    paymentId: opaque, amountMinor: INT, currency: (v) => typeof v === 'string' && CURRENCY.test(v), decimals: INT,
    channel: oneOf('web', 'ios', 'android', 'pos'), methodFamily: opaque, captureMode: oneOf('AUTO', 'MANUAL'), threeDsMode: oneOf('REQUIRED', 'PREFERRED', 'OFF'),
    rail: oneOf('card', 'wallet'), method: opaque,
  } satisfies Record<keyof PspCheckoutInput, Check>,
  refund: { pspRef: ref, refundId: opaque, amountMinor: INT, priorRefundedMinor: INT },
  capture: { pspRef: ref, paymentId: opaque, amountMinor: INT },
  void: { pspRef: ref, paymentId: opaque },
  status: { pspRef: ref, paymentId: opaque },
  chargeToken: { paymentId: opaque, tokenRef: opaque, amountMinor: INT, currency: (v) => typeof v === 'string' && CURRENCY.test(v), initiator: oneOf('CIT', 'MIT'), idempotencyKey: opaque },
};

export class ProviderFieldNotAllowedError extends Error {
  readonly code = 'PROVIDER_FIELD_NOT_ALLOWED';
  constructor(readonly operation: ProviderOperation, readonly field: string, readonly why: 'NOT_ALLOWED' | 'BAD_VALUE') {
    super(`PROVIDER_FIELD_NOT_ALLOWED: ${operation}.${field} (${why}); only allow-listed opaque fields reach a payment provider (threat 6)`); // never echoes the value
  }
}

/** Checks one adapter input against the port allow-list. Returns a fresh object with only the allowed fields; throws on any other field or a non-conforming value (fail closed). */
export function providerBoundInput<T extends object>(op: ProviderOperation, input: T): T {
  const allowed = PROVIDER_PORT_FIELDS[op]; const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries((input ?? {}) as Record<string, unknown>)) { // no input carries no field (the adapter then answers for itself, e.g. NEEDS_HUMAN when unconfigured)
    if (v === undefined) continue;
    const check = Object.hasOwn(allowed, k) ? allowed[k] : undefined; // own keys only: 'constructor' or 'toString' is never a field
    if (!check) throw new ProviderFieldNotAllowedError(op, k, 'NOT_ALLOWED');
    if (!check(v)) throw new ProviderFieldNotAllowedError(op, k, 'BAD_VALUE');
    out[k] = v;
  }
  return out as T;
}

const BOUND = Symbol('providerBound');
/** Wraps an adapter so that every outbound operation goes through the port allow-list. Webhook verification is inbound and unchanged. Idempotent. */
export function providerBound<A extends PspAdapter>(inner: A): A {
  if ((inner as unknown as Record<symbol, unknown>)[BOUND]) return inner;
  return new Proxy(inner, {
    get(t, prop, recv) {
      if (prop === BOUND) return true;
      const v = Reflect.get(t, prop, recv);
      if (typeof v !== 'function' || !(typeof prop === 'string' && Object.hasOwn(PROVIDER_PORT_FIELDS, prop))) return v; // everything else (name, capabilities, constructor, verifyWebhook) passes through untouched
      const op = prop as ProviderOperation;
      return async (i: object, ...rest: unknown[]) => (v as (...a: unknown[]) => unknown).call(t, providerBoundInput(op, i), ...rest); // async: a refusal is a rejected promise, like a provider error
    },
  });
}

/**
 * WIRE allow-list per vendor: every key path a request body, form or URL query may carry. Paths are flattened with `.`; array indices become `[]`.
 * Values under these keys are amounts, currencies, our opaque ids, our URLs, signatures, merchant codes from configuration, or the fixed texts below.
 */
export const PROVIDER_WIRE_FIELDS: Record<string, string[]> = {
  paymob: ['amount', 'currency', 'payment_methods[]', 'special_reference', 'items[].name', 'items[].amount', 'items[].description', 'items[].quantity',
    'billing_data.first_name', 'billing_data.last_name', 'billing_data.email', 'billing_data.phone_number', 'billing_data.apartment', 'billing_data.floor', 'billing_data.street',
    'billing_data.building', 'billing_data.shipping_method', 'billing_data.postal_code', 'billing_data.city', 'billing_data.country', 'billing_data.state',
    'notification_url', 'redirection_url', 'order_id', 'transaction_id', 'amount_cents', 'publicKey', 'clientSecret'],
  fawry: ['merchantCode', 'merchantRefNum', 'language', 'chargeItems[].itemId', 'chargeItems[].description', 'chargeItems[].price', 'chargeItems[].quantity', 'returnUrl', 'orderWebHookUrl',
    'signature', 'chargeRequest', 'referenceNumber', 'paymentMethod', 'amount', 'cardToken', 'customerProfileId', 'currencyCode', 'refundAmount', 'fawryRefNumber', 'reason', 'merchantRefNumber', 'enable3DS',
    'authCaptureModePayment', 'returnUrl3DS', 'cvv', 'paymentType', 'description', 'customerMobile', 'customerEmail', 'customerName'],
  stripe: ['mode', 'client_reference_id', 'success_url', 'cancel_url', 'line_items[0][quantity]', 'line_items[0][price_data][currency]', 'line_items[0][price_data][unit_amount]',
    'line_items[0][price_data][product_data][name]', 'payment_intent_data[metadata][kiorex_payment_id]', 'metadata[kiorex_payment_id]', 'payment_intent_data[metadata][kiorly_payment_id]', 'metadata[kiorly_payment_id]', 'payment_intent_data[capture_method]',
    'payment_intent', 'amount', 'metadata[kiorex_refund_id]', 'metadata[kiorly_refund_id]', 'amount_to_capture', 'expand[]'],
  gateway: ['reference', 'amountMinor', 'currency', 'capture', 'threeDs', 'returnUrl', 'webhookUrl', 'paymentRef'],
  kashier: ['merchantId', 'order', 'amount', 'currency', 'allowedMethods', 'merchantRedirect', 'serverWebhook', 'manualCapture', 'enable3DS', 'apiOperation', 'reason', 'transaction.amount'],
};
/** The only free texts a provider ever receives in a name, description, person or reason field: fixed labels, or `refund <refundId>`. */
export const PROVIDER_FIXED_TEXT = ['Kiorly payment', 'Kiorly', 'noreply@kiorly.com', 'kiorly-payment', 'Kiorly payment', 'Kiorly', 'Patient', 'NA', 'noreply@kiorex.com', 'kiorex-payment', 'ar-eg', 'en-gb'];
export const FIXED_TEXT_FIELDS = /(^|\.|\[)(name|description|first_name|last_name|email|phone_number|street|building|city|state|apartment|floor|reason|customerName|customerEmail|customerMobile|itemId)(\]|$)/;
export const isFixedProviderText = (v: string) => PROVIDER_FIXED_TEXT.includes(v) || /^refund [A-Za-z0-9_:.\-]{1,160}$/.test(v);
