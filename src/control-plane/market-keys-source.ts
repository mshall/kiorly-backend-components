/**
 * Where `MarketService` learns which markets have a `market.<cc>.live` definition when the process does not own the flag tables (the Marketplace business
 * process): the signed snapshot (`SnapshotFlagsService.knownKeys`). Unbound = the owner process: the `FlagDefinition` rows, as before.
 */
export const MARKET_KEYS_SOURCE = 'kiorly:market-keys-source';
export interface MarketKeysSource {
  knownKeys(prefix?: string): string[];
}
