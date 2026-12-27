import { DynamicModule, Module } from '@nestjs/common';
import { AdminRuntimeController } from './admin-runtime.controller';
import {
  AdminRuntimeService,
  RUNTIME_DEPENDENCY_PROBES,
  RUNTIME_IDENTITY,
  RUNTIME_STATUS_SOURCES,
  defaultRuntimeIdentity,
} from './admin-runtime.service';
import type { DependencyProbe } from './dependency-probe-runner';
import type { RuntimeIdentity, RuntimeStatusSources } from './runtime-status';

export interface AdminRuntimeOptions {
  identity?: RuntimeIdentity;
  sources?: RuntimeStatusSources;
  probes?: readonly DependencyProbe[];
}

/**
 * Not part of any composition in this version: a consumer composition mounts it explicitly (Marketplace E2-T4b, role `admin`).
 * With no probes every dependency is reported `unknown`; with no sources every status section is `unknown`.
 */
@Module({})
export class AdminRuntimeModule {
  static register(opts: AdminRuntimeOptions = {}): DynamicModule {
    return {
      module: AdminRuntimeModule,
      controllers: [AdminRuntimeController],
      providers: [
        AdminRuntimeService,
        { provide: RUNTIME_IDENTITY, useFactory: () => opts.identity ?? defaultRuntimeIdentity() },
        { provide: RUNTIME_STATUS_SOURCES, useValue: opts.sources },
        { provide: RUNTIME_DEPENDENCY_PROBES, useValue: opts.probes ?? [] },
      ],
    };
  }
}
