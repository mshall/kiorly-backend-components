import {
  PAY_ADMIN_OWNER_ERROR, PAY_ADMIN_OWNER_PORT_NAME, PayAdminOwnerError, assertPayAdminDrainKey, assertPayAdminOwnerInput,
  assertPayAdminOwnerResult, mapPayAdminRemoteError, newPayAdminDrainKey,
  type PayAdminDrainResult, type PayAdminOwnerClientLike, type PayAdminPspViewResult, type PayAdminRulesResult,
} from '../common/ports/pay-admin-owner-port';

export interface PayAdminOwnerRemoteTransport {
  call: (port: string, op: string, input: unknown, idempotencyKey?: string) => Promise<unknown>;
}
export interface PayAdminOwnerClientDeps {
  remote?: PayAdminOwnerRemoteTransport;
  newKey?: () => string;
}

/** Strictly REMOTE-only client: never holds local callbacks and never falls back to local reads. Pure module (no transport or Nest import). */
export class PayAdminOwnerClient implements PayAdminOwnerClientLike {
  constructor(private readonly deps: PayAdminOwnerClientDeps = {}) {}

  private requireRemote(): PayAdminOwnerRemoteTransport {
    if (!this.deps.remote) throw new PayAdminOwnerError(503, PAY_ADMIN_OWNER_ERROR.UNAVAILABLE, 'pay admin owner unavailable');
    return this.deps.remote;
  }

  private async request(op: string, input: Record<string, unknown>, key?: string): Promise<unknown> {
    const remote = this.requireRemote();
    try { return await remote.call(PAY_ADMIN_OWNER_PORT_NAME, op, input, key); }
    catch (e) {
      const mapped = mapPayAdminRemoteError(e);
      if (mapped.status === 400) throw new PayAdminOwnerError(400, PAY_ADMIN_OWNER_ERROR.BAD_INPUT, 'invalid pay admin owner input');
      throw new PayAdminOwnerError(503, PAY_ADMIN_OWNER_ERROR.UNAVAILABLE, 'pay admin owner unavailable', mapped.uncertain ? { uncertain: true } : undefined);
    }
  }

  async payWebhookInboxList(input?: Record<string, unknown>): Promise<Array<Record<string, unknown>>> {
    const v = assertPayAdminOwnerInput('payWebhookInboxList', input);
    return assertPayAdminOwnerResult('payWebhookInboxList', await this.request('payWebhookInboxList', v));
  }

  async payWebhookInboxDrain(input?: Record<string, unknown>, idempotencyKey?: string): Promise<PayAdminDrainResult> {
    const v = assertPayAdminOwnerInput('payWebhookInboxDrain', input);
    const key = idempotencyKey === undefined ? (this.deps.newKey ?? (() => newPayAdminDrainKey()))() : idempotencyKey;
    assertPayAdminDrainKey(key);
    return assertPayAdminOwnerResult('payWebhookInboxDrain', await this.request('payWebhookInboxDrain', v, key));
  }

  async pspSettingsView(market?: string): Promise<PayAdminPspViewResult> {
    const v = assertPayAdminOwnerInput('pspSettingsView', { market });
    return assertPayAdminOwnerResult('pspSettingsView', await this.request('pspSettingsView', v));
  }

  async marketplaceCommissionRules(market?: string): Promise<PayAdminRulesResult> {
    const v = assertPayAdminOwnerInput('marketplaceCommissionRules', { market });
    return assertPayAdminOwnerResult('marketplaceCommissionRules', await this.request('marketplaceCommissionRules', v));
  }
}
