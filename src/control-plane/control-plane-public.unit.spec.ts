import * as controlPlane from './control-plane-public';

/** F1 (W676): the public surface consumers import through `controlPlane.*` in `@kiorly/platform/core`; removing or renaming a value export fails here. */
describe('control-plane-public: SnapshotFlags value exports', () => {
  it.each(['SnapshotFlagsService', 'SNAPSHOT_FLAGS_CONSUMER', 'OWNER_ONLY_METHODS', 'flagsOwnerOnly', 'snapshotFlagsCodeDefaults', 'SnapshotFlagsModule', 'SnapshotMarketState'])('exports %s', (name) => {
    expect((controlPlane as Record<string, unknown>)[name]).toBeDefined();
  });
  it('SnapshotFlagsModule exposes forRoot and the service is the FlagsService read surface', () => {
    expect(typeof controlPlane.SnapshotFlagsModule.forRoot).toBe('function');
    expect(typeof controlPlane.SnapshotFlagsService.prototype.evaluate).toBe('function');
    expect(Array.isArray(controlPlane.OWNER_ONLY_METHODS) || typeof controlPlane.OWNER_ONLY_METHODS === 'object').toBe(true);
  });
});
