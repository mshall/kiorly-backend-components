/** Public surface of the Admin runtime endpoints (consumers import this file only). */
export { AdminRuntimeModule, type AdminRuntimeOptions } from './admin-runtime.module';
export { AdminRuntimeController } from './admin-runtime.controller';
export { AdminRuntimeService, RUNTIME_IDENTITY, RUNTIME_STATUS_SOURCES, RUNTIME_DEPENDENCY_PROBES, defaultRuntimeIdentity } from './admin-runtime.service';
export { DependencyProbeRunner, nextProbeDelayMs, type DependencyProbe, type DependencyProbeRunnerOptions } from './dependency-probe-runner';
export {
  DEPENDENCY_STATES, RUNTIME_DEPENDENCIES, PROBE_INTERVAL_MS, PROBE_TIMEOUT_MS, STALE_AFTER_INTERVALS, buildDependencyReport,
  type DependencyReport, type DependencyRow, type DependencyState, type ProbeOutcome, type RuntimeDependency,
} from './dependency-report';
export { buildRuntimeStatus, AUTH_KEY_STATES, type AuthKeyState, type RuntimeIdentity, type RuntimeStatus, type RuntimeStatusSources } from './runtime-status';
export { RUNTIME_READ_PERMISSION, RUNTIME_READ_SEATS, hasRuntimeRead } from './runtime-permission';
