import type { PayWebhookInboxService, PspConfigService } from '../pay/pay-public';
import type { MarketplaceCommissionService } from '../commissions/commissions-public';

export const PAY_ADMIN_OWNER_LOCAL_HANDLERS = Symbol('PAY_ADMIN_OWNER_LOCAL_HANDLERS');

export interface PayAdminLocalHandlers {
  payWebhookInboxList: (input?: { state?: string; take?: number }) => Promise<unknown>;
  payWebhookInboxDrain: (input?: { limit?: number }) => Promise<unknown>;
  pspSettingsView: (input?: { market?: string }) => Promise<unknown>;
  marketplaceCommissionRules: (input?: { market?: string }) => Promise<unknown>;
}

/** Positional adapters over the owner's local services (service default clock and defaults apply; caller never supplies a clock). */
export function buildPayAdminLocalHandlers(deps: { inbox: PayWebhookInboxService; psp: PspConfigService; commission: MarketplaceCommissionService }): PayAdminLocalHandlers {
  return {
    payWebhookInboxList: (input) => deps.inbox.list(input?.state, input?.take),
    payWebhookInboxDrain: (input) => deps.inbox.drain(input?.limit),
    pspSettingsView: (input) => deps.psp.view(input?.market),
    marketplaceCommissionRules: (input) => deps.commission.list(input?.market),
  };
}
