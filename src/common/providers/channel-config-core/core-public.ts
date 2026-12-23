// The pure channel-config surface the provider layer reads (document, catalogue, secret resolution). No Nest module, no messaging import.
export { providerSpec, providersFor } from './provider-catalog';
export type { AnyChannel } from './provider-catalog';
export { runtimeChannelEnv, orderOf } from './channel-config';
export type { ChannelConfigDoc, ChannelEntry } from './channel-config';
export { defaultSecretResolver, loadChannelConfigDoc } from './boot';
export type { SecretResolver } from './secret-ref';
