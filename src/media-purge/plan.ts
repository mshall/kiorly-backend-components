import { batchPaths, normalisePurgePaths } from '../platform/adapters/cdn/cdn-purge.port';
import type { InventoryResult } from './types';

export interface PurgePlan { invalidatePaths: string[]; probePaths: string[]; fallbackCause: string | null }
export const WILDCARD_PATH = '/*';

/**
 * Pure. Targeted by default: original, thumbnails and transformed derivatives, cached pages and published references. Never the wildcard by default.
 * The controlled tenant-wide fallback is chosen only when the inventory says it is incomplete or a path cannot be expressed as an invalidation path.
 * Probe paths are the media paths only (a page that embeds the image stays served after the image is gone).
 */
export function planPurge(inv: InventoryResult): PurgePlan {
  const media = normalisePurgePaths([inv.original, ...inv.derivatives, ...inv.references]);
  const pages = normalisePurgePaths(inv.pages);
  const probePaths = media.paths;
  if (!probePaths.length) throw new Error('inventory has no usable media path');
  const rejected = media.rejected.length + pages.rejected.length;
  const cause = !inv.complete ? 'INVENTORY_INCOMPLETE' : rejected ? 'PATH_REJECTED' : null;
  const targeted = [...new Set([...media.paths, ...pages.paths])];
  return { invalidatePaths: cause ? [WILDCARD_PATH] : targeted, probePaths, fallbackCause: cause };
}

export const batchesOf = (paths: readonly string[]) => batchPaths(paths);
