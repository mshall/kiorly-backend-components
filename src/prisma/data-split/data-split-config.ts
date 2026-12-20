import { DEFAULT_DB_URL } from '../client-factory';
import type { DatabaseName } from '../../service-profile/consumer-inputs';

/**
 * Feature switch for the three-database split (Docs/DATA_SEPARATION_PLAN.md section 5).
 *   DATA_SPLIT_ENABLED unset or not "true": every database name resolves to DATABASE_URL (the current single database). DATABASE_URL_* are ignored. Nothing changes.
 *   DATA_SPLIT_ENABLED=true: DATABASE_URL_MARKETPLACE, DATABASE_URL_PROVIDER and DATABASE_URL_PLATFORM must ALL be set (a partial flip is refused). They may still point at one
 *   database (rehearsal of the code path without moving data) or at three databases (the real split).
 */
export const DATABASE_NAMES: readonly DatabaseName[] = ['MARKETPLACE', 'PROVIDER', 'PLATFORM'];

export interface DataSplitConfig {
  enabled: boolean;
  urls: Record<DatabaseName, string>;
  /** true when at least two names resolve to different URLs (separate pools and clients are needed). */
  distinct: boolean;
  warnings: string[];
}

export function resolveDataSplit(env: NodeJS.ProcessEnv = process.env): DataSplitConfig {
  const base = env.DATABASE_URL?.trim() || DEFAULT_DB_URL;
  const enabled = (env.DATA_SPLIT_ENABLED ?? '').trim().toLowerCase() === 'true';
  const warnings: string[] = [];
  const set = DATABASE_NAMES.filter((d) => (env[`DATABASE_URL_${d}`] ?? '').trim() !== '');
  if (!enabled) {
    if (set.length) warnings.push(`DATABASE_URL_${set.join(', DATABASE_URL_')} set but DATA_SPLIT_ENABLED is not "true": ignored, single database in use`);
    return { enabled: false, urls: { MARKETPLACE: base, PROVIDER: base, PLATFORM: base }, distinct: false, warnings };
  }
  if (set.length !== DATABASE_NAMES.length) {
    throw new Error(`DATA_SPLIT_ENABLED=true needs DATABASE_URL_MARKETPLACE, DATABASE_URL_PROVIDER and DATABASE_URL_PLATFORM; missing: ${DATABASE_NAMES.filter((d) => !set.includes(d)).map((d) => `DATABASE_URL_${d}`).join(', ')}`);
  }
  const urls = Object.fromEntries(DATABASE_NAMES.map((d) => [d, (env[`DATABASE_URL_${d}`] as string).trim()])) as Record<DatabaseName, string>;
  return { enabled: true, urls, distinct: new Set(Object.values(urls)).size > 1, warnings };
}
