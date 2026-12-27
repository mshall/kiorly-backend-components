import 'reflect-metadata';
import { describe, expect, it, jest } from '@jest/globals';
import { Test } from '@nestjs/testing';
import { AdminRuntimeController } from './admin-runtime.controller';
import { AdminRuntimeModule } from './admin-runtime.module';
import { AdminRuntimeService, defaultRuntimeIdentity } from './admin-runtime.service';
import type { DependencyProbe } from './dependency-probe-runner';

const identity = { role: 'admin', artifactId: 'sha-1', startedAtMs: Date.now() - 5_000 };

describe('AdminRuntimeModule (real Nest module boot)', () => {
  it('boots with defaults: no sources, no probes, every section and dependency unknown, nothing scheduled', async () => {
    const mod = await Test.createTestingModule({ imports: [AdminRuntimeModule.register({ identity })] }).compile();
    await mod.init();
    const c = mod.get(AdminRuntimeController);
    const status = c.status();
    expect(status).toMatchObject({ role: 'admin', artifact: { id: 'sha-1' }, flagSnapshot: { state: 'unknown' }, authKeys: { state: 'unknown' }, schema: { state: 'unknown' } });
    expect(c.dependencies().dependencies.every((d) => d.state === 'unknown')).toBe(true);
    await mod.close();
  });

  it('a request never runs a probe: reads are served from the last results', async () => {
    const run = jest.fn(async () => ({ state: 'ok', completeness: 'full' }) as never);
    const probe: DependencyProbe = { dependency: 'marketplace', source: 'peer /health/ready', run };
    const svc = new AdminRuntimeService(identity, undefined, [probe]);
    svc.status(); svc.dependencies(); svc.dependencies();
    expect(run).not.toHaveBeenCalled();
  });

  it('the controller routes carry no-store and the permission seat list', () => {
    for (const h of ['status', 'dependencies'] as const) {
      const fn = AdminRuntimeController.prototype[h];
      expect(Reflect.getMetadata('kx:roles', fn)).toEqual(['platform_owner', 'super_admin']);
      expect(Reflect.getMetadata('__httpCode__', fn)).toBeUndefined();
      expect(Reflect.getMetadata('__headers__', fn)).toEqual([{ name: 'Cache-Control', value: 'no-store' }]);
    }
    expect(Reflect.getMetadata('path', AdminRuntimeController)).toBe('admin/runtime');
  });

  it('only GET handlers exist on the controller (no write route)', () => {
    const names = Object.getOwnPropertyNames(AdminRuntimeController.prototype).filter((n) => n !== 'constructor');
    expect(names.sort()).toEqual(['dependencies', 'status']);
    for (const n of names) expect(Reflect.getMetadata('method', (AdminRuntimeController.prototype as never)[n])).toBe(0);
  });

  it('the default identity reads the role from the environment and refuses an invalid role', () => {
    expect(defaultRuntimeIdentity({ KIORLY_SERVICE_ROLE: 'admin', KIORLY_ARTIFACT_ID: ' img-9 ' })).toMatchObject({ role: 'admin', artifactId: 'img-9' });
    expect(defaultRuntimeIdentity({}).artifactId).toBeNull();
    expect(() => defaultRuntimeIdentity({ KIORLY_SERVICE_ROLE: 'nonsense' })).toThrow();
  });
});
