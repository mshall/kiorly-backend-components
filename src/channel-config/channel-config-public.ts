export { ChannelConfigModule } from './channel-config.module';
export { reportDeliveryFailure, reportDeliverySuccess, isRetryableError } from './dead-letter';
export { bootChannelConfig } from './boot';
export { validateChannelConfig, ChannelConfigError } from './channel-config';
// PROVIDER-ADAPTERS: what src/providers reads (document, catalogue of the family channels, secret resolution). No secret value is ever exported from here besides through SecretResolver.resolve.
export { ALL_CHANNELS, FAMILY_CHANNELS, providerSpec, providersFor, isFamilyChannel } from './provider-catalog';
export type { AnyChannel, FamilyChannel, ChannelMode, ChannelEnvironment, ProviderSpec } from './provider-catalog';
export { runtimeChannelEnv, orderOf, founderValues } from './channel-config';
export type { ChannelConfigDoc, ChannelEntry } from './channel-config';
export { defaultSecretResolver, loadChannelConfigDoc } from './boot';
export { SecretResolver, parseSecretRef } from './secret-ref';
export { looksLikeSecretValue } from './secret-ref';
export { setCommsSettings, providerOrderFor, rateFor } from './comms-settings';
export type { ProviderRate } from './channel-config';
