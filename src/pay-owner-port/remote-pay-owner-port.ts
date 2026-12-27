import { HttpPortTransport, PortError, PortUnavailableError } from '../service-ports/service-ports-public';
import { PORT_DEFS } from '../common/ports/port-definitions';
import {
  PAY_OWNER_ERROR, PAY_OWNER_PORT_NAME, PayOwnerPortError, assertPayOwnerCommand,
  type PayOwnerCaptureCommand, type PayOwnerCaptureView, type PayOwnerHoldCommand, type PayOwnerHoldView, type PayOwnerIntentCommand, type PayOwnerIntentQuery, type PayOwnerIntentView, type PayOwnerOp, type PayOwnerPaymentTenantQuery, type PayOwnerPaymentTenantView, type PayOwnerPayLinkCommand, type PayOwnerPayLinkView,
  type PayOwnerPayoutRequestCommand, type PayOwnerPayoutView, type PayOwnerPort, type PayOwnerRefundCommand, type PayOwnerRefundView, type PayOwnerReleaseCommand, type PayOwnerReleaseView,
} from '../common/ports/pay-owner-port';

/** Maps a transport failure to the port's typed error. Timeout, network, 5xx, 429, an open circuit and an unconfigured peer all mean "the outcome is unknown or the owner is down": 503 PAY_OWNER_UNAVAILABLE, retry with the SAME key. */
export function payOwnerHttpError(e: unknown): PayOwnerPortError {
  if (e instanceof PayOwnerPortError) return e;
  if (e instanceof PortUnavailableError) return new PayOwnerPortError(503, PAY_OWNER_ERROR.UNAVAILABLE, `the Pay owner did not answer: ${e.code}`, true, { reason: e.code, uncertain: e.uncertain });
  if (e instanceof PortError) return new PayOwnerPortError(e.status, e.code, e.message, false, e.extra);
  return new PayOwnerPortError(503, PAY_OWNER_ERROR.UNAVAILABLE, 'the Pay owner call failed', true);
}

/**
 * The caller-side implementation for a service whose own database does not own the Pay ledger. It holds NO state and writes NOTHING locally: every operation is one signed call (HttpPortTransport: HMAC, nonce,
 * per-op timeout, circuit breaker, retries with the SAME key only) to the owner's `pay-owner` port. The command is validated first (tenant, key, no card data), so a malformed command never leaves the process.
 * No partial money state is possible here: the owner runs a command in one transaction and stores its answer per key; a timeout leaves the outcome unknown and a retry with the same key replays it.
 */
export class RemotePayOwnerPort implements PayOwnerPort {
  readonly mode = 'REMOTE' as const;
  constructor(private readonly transport: HttpPortTransport = new HttpPortTransport()) {}

  private async call<T>(op: PayOwnerOp, input: object): Promise<T> {
    assertPayOwnerCommand(op, input);
    const key = (input as { idempotencyKey?: string }).idempotencyKey;
    try { return (await this.transport.call<T>(PORT_DEFS[PAY_OWNER_PORT_NAME], op, input, key)) as T; } catch (e) { throw payOwnerHttpError(e); }
  }
  createIntent(c: PayOwnerIntentCommand) { return this.call<PayOwnerIntentView>('createIntent', c); }
  refund(c: PayOwnerRefundCommand) { return this.call<PayOwnerRefundView>('refund', c); }
  release(c: PayOwnerReleaseCommand) { return this.call<PayOwnerReleaseView>('release', c); }
  capture(c: PayOwnerCaptureCommand) { return this.call<PayOwnerCaptureView>('capture', c); }
  hold(c: PayOwnerHoldCommand) { return this.call<PayOwnerHoldView>('hold', c); }
  requestPayout(c: PayOwnerPayoutRequestCommand) { return this.call<PayOwnerPayoutView>('requestPayout', c); }
  createPayLink(c: PayOwnerPayLinkCommand) { return this.call<PayOwnerPayLinkView>('createPayLink', c); }
  async getIntent(q: PayOwnerIntentQuery) { const r = await this.call<PayOwnerIntentView | null>('getIntent', q); return r ?? null; }
  /**
   * F4 tenant lookup over the signed port. Local 400 validation runs before the wire (bad product/paymentId never leaves the process).
   * ONLY a genuine `{ result: null }` body gives `null`: an undefined result from an empty / `{}` / non-JSON 200 body is a broken envelope and fails 503.
   * Only genuine validation/auth refusals (401, 403, and 400 with PAY_OWNER_BAD_INPUT or PAY_OWNER_CARD_DATA_REFUSED) keep their status; stale-owner or
   * unserved-port 404s (PORT_NOT_SERVED / PORT_UNKNOWN_OP / PORT_REJECTED), 409 and every 5xx/timeout fail closed as 503 PAY_OWNER_UNAVAILABLE.
   */
  async getPaymentTenant(q: PayOwnerPaymentTenantQuery): Promise<PayOwnerPaymentTenantView | null> {
    assertPayOwnerCommand('getPaymentTenant', q);
    try {
      const r = await this.call<PayOwnerPaymentTenantView | null>('getPaymentTenant', q);
      if (r === null) return null;
      if (typeof r !== 'object' || typeof r.tenantRef !== 'string' || !r.tenantRef) throw new PayOwnerPortError(503, PAY_OWNER_ERROR.UNAVAILABLE, 'the Pay owner tenant lookup answer is invalid', true);
      return { tenantRef: r.tenantRef, bookingId: typeof r.bookingId === 'string' ? r.bookingId : null };
    }
    catch (e) {
      const m = payOwnerHttpError(e);
      const keepRefusal = m.status === 401 || m.status === 403 || (m.status === 400 && (m.code === PAY_OWNER_ERROR.BAD_INPUT || m.code === PAY_OWNER_ERROR.CARD_DATA));
      if (keepRefusal) throw m;
      throw new PayOwnerPortError(503, PAY_OWNER_ERROR.UNAVAILABLE, 'the Pay owner did not answer the tenant lookup', true, m.extra);
    }
  }
}
