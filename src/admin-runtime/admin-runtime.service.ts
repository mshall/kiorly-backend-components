import { Inject, Injectable, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { resolveServiceRole } from '../service-profile/service-profile-public';
import { DependencyProbeRunner, type DependencyProbe } from './dependency-probe-runner';
import type { DependencyReport } from './dependency-report';
import { buildRuntimeStatus, type RuntimeIdentity, type RuntimeStatus, type RuntimeStatusSources } from './runtime-status';

export const RUNTIME_IDENTITY = Symbol('RUNTIME_IDENTITY');
export const RUNTIME_STATUS_SOURCES = Symbol('RUNTIME_STATUS_SOURCES');
export const RUNTIME_DEPENDENCY_PROBES = Symbol('RUNTIME_DEPENDENCY_PROBES');

/** Default identity: the composed role and `KIORLY_ARTIFACT_ID` (a build or image id, set by the release; absent means the status says `null`, never a guess). */
export function defaultRuntimeIdentity(env: Record<string, string | undefined> = process.env): RuntimeIdentity {
  return { role: resolveServiceRole(env), artifactId: env.KIORLY_ARTIFACT_ID?.trim() || null, startedAtMs: Date.now() };
}

/** Reads state only. The probe runner runs in the background; a request never contacts a peer. */
@Injectable()
export class AdminRuntimeService implements OnModuleInit, OnModuleDestroy {
  private readonly runner: DependencyProbeRunner;

  constructor(
    @Inject(RUNTIME_IDENTITY) private readonly identity: RuntimeIdentity,
    @Optional() @Inject(RUNTIME_STATUS_SOURCES) private readonly sources?: RuntimeStatusSources,
    @Optional() @Inject(RUNTIME_DEPENDENCY_PROBES) probes?: readonly DependencyProbe[],
  ) {
    this.runner = new DependencyProbeRunner(probes ?? []);
  }

  onModuleInit(): void { this.runner.start(); }
  onModuleDestroy(): void { this.runner.stop(); }

  status(): RuntimeStatus { return buildRuntimeStatus(this.identity, this.sources, Date.now()); }
  dependencies(): DependencyReport { return this.runner.report(); }
}
