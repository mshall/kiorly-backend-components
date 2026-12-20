/**
 * Depth Master section 04: the deployment mode (KIORLY_DEPLOYMENT_MODE). Mirrors the shared engine `demo-mode` (workspace platform/engines/demo-mode.ts).
 * INTERNAL_TEST and INVESTOR_DEMO never deliver externally, never make a paid model call and never move money or publish reviews.
 * UNSET keeps today's behaviour (the existing environment guards decide); a value that is set but not recognised fails closed.
 */
export type DeploymentMode = 'INTERNAL_TEST' | 'INVESTOR_DEMO' | 'PUBLIC_PRELAUNCH' | 'LIVE';
const MODES = new Set<string>(['INTERNAL_TEST', 'INVESTOR_DEMO', 'PUBLIC_PRELAUNCH', 'LIVE']);
export const parseDeploymentMode = (v: string | undefined): DeploymentMode | null => {
  const s = (v ?? '').trim().toUpperCase().replace(/[- ]/g, '_');
  return MODES.has(s) ? (s as DeploymentMode) : null;
};
/** True when no external call, delivery, write to production data, review publication or money movement may happen. */
export function isIsolatedMode(raw: string | undefined = process.env.KIORLY_DEPLOYMENT_MODE): boolean {
  if (raw === undefined || raw.trim() === '') return false;
  const m = parseDeploymentMode(raw);
  return m === null || m === 'INTERNAL_TEST' || m === 'INVESTOR_DEMO';
}
