/**
 * Market state read (`MarketStateRead`, the answer the Provider asks the Marketplace for over the signed port) on top of `SnapshotFlagsService`.
 * Same rules as `MarketService` on a full database: a market is LIVE only while `market.<cc>.live` is effective (not OFF and its gate evidence recorded by a
 * human), an unknown market is never live, and the answer for a key the snapshot does not carry follows the cold rule (launch-locked: closed).
 */
import { ApiError, forbidden } from '../common/errors';
import type { SnapshotFlagsService } from './snapshot-flags.service';

export interface SnapshotMarketRow { code: string; live: boolean; flag: string; state: string }

const KEY = (cc: string): string => `market.${cc.toLowerCase()}.live`;

export class SnapshotMarketState {
  constructor(private readonly flags: SnapshotFlagsService) {}

  /** Markets that have a `market.<cc>.live` definition (snapshot keys plus catalogue defaults). */
  async known(): Promise<string[]> {
    return this.flags
      .knownKeys('market.')
      .filter((k) => k.endsWith('.live'))
      .map((k) => k.split('.')[1].toUpperCase())
      .filter((c) => /^[A-Z]{2}$/.test(c))
      .sort();
  }
  async isLive(cc: string): Promise<boolean> {
    if (!(await this.known()).includes(cc.toUpperCase())) return false; // unknown market is never live
    return this.flags.isEnabled(KEY(cc), { market: cc.toUpperCase() });
  }
  async liveMarkets(): Promise<string[]> {
    const out: string[] = [];
    for (const cc of await this.known()) if (await this.flags.isEnabled(KEY(cc), { market: cc })) out.push(cc);
    return out;
  }
  async list(): Promise<SnapshotMarketRow[]> {
    const out: SnapshotMarketRow[] = [];
    for (const cc of await this.known()) {
      const r = await this.flags.evaluate(KEY(cc), { market: cc });
      out.push({ code: cc, live: r.effective, flag: KEY(cc), state: r.effective ? 'LIVE' : r.reason });
    }
    return out;
  }
  async assertLive(cc: string): Promise<void> {
    if (!(await this.known()).includes(cc.toUpperCase())) throw new ApiError(404, 'MARKET_UNKNOWN', 'Unknown market');
    const r = await this.flags.evaluate(KEY(cc), { market: cc.toUpperCase() });
    if (!r.effective) throw forbidden('FEATURE_DISABLED', 'This market is not live yet', { key: KEY(cc), scope: r.scope ?? 'GATE', reason: r.reason });
  }
}
