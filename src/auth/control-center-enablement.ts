/**
 * Control Center programme enablement and emergency switches (founder 12 Dec 2026).
 *
 * Shell (`CONTROL_CENTER_ENABLED`) is ON by default in every environment.
 * Set it to false only as an emergency kill of Control Center APIs under `admin/internal/*`
 * (except `me`) and the ops shell nav. Product `admin/bookings` / Pay stay independently gated.
 *
 * Finer switches (also default ON) let operators freeze risky surfaces without taking the whole
 * shell down — and without touching Gate-independent product paths (patient bookings, standalone
 * Business clinical ops, live Pay / Gate D):
 *
 * - CONTROL_CENTER_ADMIN_WRITES_ENABLED=false → refuse CC admin writers, provider/org suspension,
 *   migration apply, sensitive exports and high-risk bulk ops
 * - CONTROL_CENTER_ELEVATION_ENABLED=false → refuse new JIT request / approve / activate and staff role grants
 *   (reject / cancel / revoke / offboard stay allowed so open elevations can still be ended)
 * - CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED=false → refuse pricing / commission publication, refunds,
 *   settlement initiation and financial adjustments (commercial simulate stays allowed — SIMULATED-only;
 *   propose / withdraw stay up; Gate D untouched)
 *
 * The route inventory lives in `control-center-emergency-gates.ts`; `ControlCenterEmergencyGuard` enforces it.
 *
 * This does NOT turn on live Pay, AI, or other launch-locked catalogue flags —
 * those stay gated by their own evidence rules.
 *
 * Pure module (no Nest imports): callers convert denials via `assertControlCenterCapability`
 * in `control-center-enablement-guard.ts` (P12 service) so jwt-auth.guard stays shell-only.
 */

export type ControlCenterEnv = 'local' | 'test' | 'staging' | 'pilot' | 'prod';

/** Conceptual emergency surfaces beyond the shell-only kill switch. */
export type ControlCenterCapability = 'shell' | 'adminWrites' | 'elevation' | 'financialMutations';

export const CONTROL_CENTER_CAPABILITY_ENV: Record<ControlCenterCapability, string> = {
  shell: 'CONTROL_CENTER_ENABLED',
  adminWrites: 'CONTROL_CENTER_ADMIN_WRITES_ENABLED',
  elevation: 'CONTROL_CENTER_ELEVATION_ENABLED',
  financialMutations: 'CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED',
};

/** Env values that mean "explicitly off" (fail-safe parse; unset / empty = ON). */
function envFlagOn(raw: string | undefined): boolean {
  const v = (raw ?? 'true').trim().toLowerCase();
  return v !== 'false' && v !== '0' && v !== 'off';
}

/** Shell availability — alias kept for existing call sites / jwt kill-switch path. */
export function controlCenterEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envFlagOn(env.CONTROL_CENTER_ENABLED);
}

export function controlCenterCapabilityEnabled(
  capability: ControlCenterCapability,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const key = CONTROL_CENTER_CAPABILITY_ENV[capability];
  return envFlagOn(env[key]);
}

export type ControlCenterCapabilityDenial = {
  code: 'FEATURE_DISABLED';
  key: string;
  scope: 'env';
  capability: ControlCenterCapability;
  message: string;
};

/** Pure denial descriptor when a capability is off; `null` when allowed. */
export function controlCenterCapabilityDenial(
  capability: ControlCenterCapability,
  env: NodeJS.ProcessEnv = process.env,
): ControlCenterCapabilityDenial | null {
  if (controlCenterCapabilityEnabled(capability, env)) return null;
  const key = CONTROL_CENTER_CAPABILITY_ENV[capability];
  return {
    code: 'FEATURE_DISABLED',
    key,
    scope: 'env',
    capability,
    message: `Control Center ${capability} is disabled by ${key}=false`,
  };
}

export type ControlCenterEnablement = {
  /** Shell ON — same as `shell`. */
  enabled: boolean;
  shell: boolean;
  adminWrites: boolean;
  elevation: boolean;
  financialMutations: boolean;
  defaultOn: boolean;
  environments: ControlCenterEnv[];
  /** Back-compat: shell kill switch string. */
  killSwitch: 'CONTROL_CENTER_ENABLED=false';
  /** Per-capability emergency off values. */
  killSwitches: {
    shell: 'CONTROL_CENTER_ENABLED=false';
    adminWrites: 'CONTROL_CENTER_ADMIN_WRITES_ENABLED=false';
    elevation: 'CONTROL_CENTER_ELEVATION_ENABLED=false';
    financialMutations: 'CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED=false';
  };
  excludes: string[];
};

export function controlCenterEnablement(env: NodeJS.ProcessEnv = process.env): ControlCenterEnablement {
  const shell = controlCenterCapabilityEnabled('shell', env);
  return {
    enabled: shell,
    shell,
    adminWrites: controlCenterCapabilityEnabled('adminWrites', env),
    elevation: controlCenterCapabilityEnabled('elevation', env),
    financialMutations: controlCenterCapabilityEnabled('financialMutations', env),
    defaultOn: true,
    environments: ['local', 'test', 'staging', 'pilot', 'prod'],
    killSwitch: 'CONTROL_CENTER_ENABLED=false',
    killSwitches: {
      shell: 'CONTROL_CENTER_ENABLED=false',
      adminWrites: 'CONTROL_CENTER_ADMIN_WRITES_ENABLED=false',
      elevation: 'CONTROL_CENTER_ELEVATION_ENABLED=false',
      financialMutations: 'CONTROL_CENTER_FINANCIAL_MUTATIONS_ENABLED=false',
    },
    excludes: [
      'live Pay / Gate D',
      'AI catalogue flags',
      'launch-locked money/messaging flags',
      'kiorly.insurance_control_center',
      'patient bookings',
      'standalone Business clinical ops',
    ],
  };
}
