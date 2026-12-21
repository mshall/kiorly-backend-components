/**
 * Nest-facing asserts for Control Center emergency switches.
 * Kept separate from the pure enablement module so unit fixtures stay Nest-free
 * and jwt-auth.guard need not grow finer-switch branches (shell remains the only guard gate).
 */
import { forbidden } from '../common/errors';
import {
  controlCenterCapabilityDenial,
  type ControlCenterCapability,
} from './control-center-enablement';

export function assertControlCenterCapability(
  capability: ControlCenterCapability,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const denial = controlCenterCapabilityDenial(capability, env);
  if (!denial) return;
  throw forbidden(denial.code, denial.message, {
    key: denial.key,
    scope: denial.scope,
    capability: denial.capability,
  });
}
