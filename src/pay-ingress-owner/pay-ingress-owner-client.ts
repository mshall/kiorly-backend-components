import {
  PAY_INGRESS_OWNER_ERROR, PAY_INGRESS_OWNER_PORT_NAME, PayIngressOwnerError, assertPayIngressAck, assertPayIngressKey, assertPayIngressWebhookInput,
  mapPayIngressRemoteError, newPayIngressKey, type PayIngressAck, type PayIngressOwnerClientLike, type PayIngressWebhookInput,
} from './pay-ingress-owner-contract';

export interface PayIngressOwnerRemoteTransport {
  call: (port: string, op: string, input: unknown, idempotencyKey?: string) => Promise<unknown>;
}
export interface PayIngressOwnerClientDeps {
  remote?: PayIngressOwnerRemoteTransport;
  newKey?: () => string;
}

/**
 * Strictly REMOTE-only client of the PLATFORM owner ingress op: it holds no local callback, no PayService and never falls back to a local read or write.
 * One signed call per logical delivery; the key (`pay-ingress:<uuid>`) is fresh for every delivery so a PSP redelivery reaches the owner inbox and is
 * answered DUPLICATE, while transport retries of the SAME delivery reuse the SAME key (the owner replays its stored ack). Pure module: no Nest or Prisma import.
 */
export class PayIngressOwnerClient implements PayIngressOwnerClientLike {
  constructor(private readonly deps: PayIngressOwnerClientDeps = {}) {}

  async acceptPspWebhook(input: PayIngressWebhookInput): Promise<PayIngressAck> {
    const v = assertPayIngressWebhookInput(input); // malformed input never leaves the process
    const remote = this.deps.remote;
    if (!remote) throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'pay ingress owner unavailable');
    const key = (this.deps.newKey ?? (() => newPayIngressKey()))();
    assertPayIngressKey(key);
    let raw: unknown;
    try { raw = await remote.call(PAY_INGRESS_OWNER_PORT_NAME, 'acceptPspWebhook', v, key); }
    catch (e) {
      const mapped = mapPayIngressRemoteError(e);
      if (mapped.status === 400) throw new PayIngressOwnerError(400, PAY_INGRESS_OWNER_ERROR.BAD_INPUT, 'invalid PSP delivery');
      throw new PayIngressOwnerError(503, PAY_INGRESS_OWNER_ERROR.UNAVAILABLE, 'pay ingress owner unavailable');
    }
    return assertPayIngressAck(raw);
  }
}
