/**
 * Default signing / verification and the catalogue-derived classifiers. This is the ONLY file of the module that imports `@kiorly/contracts`
 * (an optional peer of the package): the wire format, canonical JSON, snapshot HMAC and request signing stay one shared copy there.
 */
import { FLAG_CATALOGUE, signControlPlaneRequest, verifySnapshot } from '@kiorly/contracts';
import type { FlagSnapshot, FlagSnapshotCrypto } from './flag-snapshot.types';

export const contractsFlagSnapshotCrypto: FlagSnapshotCrypto = {
  signRequest: (i) =>
    signControlPlaneRequest({ productKey: i.productKey, productSecret: i.secret, method: i.method, path: i.path, timestamp: i.timestamp, nonce: i.nonce }).headers,
  verifySnapshot: (secret: string, snapshot: FlagSnapshot) => verifySnapshot(secret, snapshot as unknown as Record<string, unknown>),
};

type CatalogueRow = { key: string; class?: string; launchLocked?: boolean; gate?: string | null; dependsOn?: readonly string[]; orgScope?: unknown; edition?: unknown };
const CATALOGUE = FLAG_CATALOGUE as unknown as readonly CatalogueRow[];
const BY_KEY = new Map<string, CatalogueRow>(CATALOGUE.map((f) => [f.key, f]));
const MFA_GATED = new Set(CATALOGUE.filter((f) => /mfa/i.test(f.gate ?? '')).map((f) => f.key));

/** MFA-gated flags (catalogue `gate` mentions MFA) are human-only: never held open past the base bound. */
export const catalogueIsMfaGated = (key: string): boolean => MFA_GATED.has(key);

/** True when the catalogue marks the key launch-locked (the snapshot row wins when it carries the bit). */
export const catalogueIsLaunchLocked = (key: string): boolean => BY_KEY.get(key)?.launchLocked === true;

/**
 * Cold-start ordinary class (provider-services D2): Module/AI, not launch-locked, no org scope or edition, every dependency ordinary too.
 * Anything else (launch-locked, readiness, real-channel, unknown keys) stays CLOSED while COLD.
 */
export function catalogueColdOrdinary(key: string, depth = 0): boolean {
  if (depth > 8) return false;
  const e = BY_KEY.get(key);
  if (!e || e.launchLocked) return false;
  const cls = e.class;
  if (cls !== 'Module' && cls !== 'AI') return false;
  if (e.orgScope || e.edition) return false;
  return (e.dependsOn ?? []).every((d) => catalogueColdOrdinary(d, depth + 1));
}
