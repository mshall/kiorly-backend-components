import { Reflector } from '@nestjs/core';
import { FlagGuard, REQUIRES_FLAG } from './flag.guard';
import { FlagDecisionOverlay, ShadowStats, shadowCompare, snapshotMode } from './flag-decision-overlay';
import { forbidden } from '../common/errors';

/** AH-B8 P3: shadow comparison is observation only; the local decision is always the enforced one. */
const ctx = (req: any) => ({ switchToHttp: () => ({ getRequest: () => req }), getHandler: () => 'h', getClass: () => 'c' }) as any;
const reflector = { getAllAndOverride: jest.fn((k: string) => (k === REQUIRES_FLAG ? 'clinic.payers_tpa' : undefined)) } as unknown as Reflector;
const ov = (d: { enabled: boolean; enforced?: boolean; reason?: string }): FlagDecisionOverlay => ({ evaluate: jest.fn(() => ({ enforced: true, reason: 'default', ...d })) });
const off = () => jest.fn(async () => { throw forbidden('FEATURE_DISABLED', 'x'); });
const on = () => jest.fn(async () => undefined);
const req = { headers: {} };

afterEach(() => { delete process.env.KIORLY_FLAGS_SNAPSHOT_MODE; });

describe('snapshotMode', () => {
  it('defaults to off; unknown values are off', () => {
    expect(snapshotMode({})).toBe('off');
    expect(snapshotMode({ KIORLY_FLAGS_SNAPSHOT_MODE: 'bogus' })).toBe('off');
    expect(snapshotMode({ KIORLY_FLAGS_SNAPSHOT_MODE: ' Shadow ' })).toBe('shadow');
  });
});

describe('shadowCompare', () => {
  it('counts agree, disagree (key kept), skip for cold/unmanaged/not enforced, and error without throwing', () => {
    const s = new ShadowStats(); const log = jest.fn();
    shadowCompare(ov({ enabled: true }), 'k.a', {}, true, s, log);
    shadowCompare(ov({ enabled: false }), 'k.b', {}, true, s, log);
    shadowCompare(ov({ enabled: true, reason: 'cold_default' }), 'k.c', {}, false, s, log);
    shadowCompare(ov({ enabled: false, reason: 'cold_no_snapshot' }), 'k.d', {}, true, s, log);
    shadowCompare(ov({ enabled: false, enforced: false, reason: 'unmanaged' }), 'k.e', {}, true, s, log);
    shadowCompare({ evaluate: () => { throw new Error('boom'); } }, 'k.f', {}, true, s, log);
    expect(s.view()).toEqual({ compared: 2, agreed: 1, disagreed: 1, skipped: 3, errors: 1, disagreementKeys: ['k.b'] });
    expect(log).toHaveBeenCalledTimes(1);
  });
});

describe('FlagGuard shadow mode', () => {
  it('mode off or no overlay: the overlay is never consulted', async () => {
    const o = ov({ enabled: false });
    await new FlagGuard(reflector, { assertEnabled: on() } as any, o).canActivate(ctx(req));
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'shadow';
    await new FlagGuard(reflector, { assertEnabled: on() } as any).canActivate(ctx(req));
    expect(o.evaluate).not.toHaveBeenCalled();
  });
  it('shadow: local ON is enforced even when the overlay says OFF', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'shadow';
    const o = ov({ enabled: false });
    await expect(new FlagGuard(reflector, { assertEnabled: on() } as any, o).canActivate(ctx(req))).resolves.toBe(true);
    expect(o.evaluate).toHaveBeenCalledTimes(1);
  });
  it('shadow: local OFF is enforced (403) even when the overlay says ON', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'shadow';
    const o = ov({ enabled: true });
    await expect(new FlagGuard(reflector, { assertEnabled: off() } as any, o).canActivate(ctx(req))).rejects.toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(o.evaluate).toHaveBeenCalledTimes(1);
  });
  it('shadow: a local infrastructure error is rethrown unchanged and not compared', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'shadow';
    const o = ov({ enabled: true });
    await expect(new FlagGuard(reflector, { assertEnabled: jest.fn(async () => { throw new Error('db down'); }) } as any, o).canActivate(ctx(req))).rejects.toThrow('db down');
    expect(o.evaluate).not.toHaveBeenCalled();
  });
  it('shadow: an overlay that throws never affects the request', async () => {
    process.env.KIORLY_FLAGS_SNAPSHOT_MODE = 'shadow';
    const o: FlagDecisionOverlay = { evaluate: () => { throw new Error('overlay broke'); } };
    await expect(new FlagGuard(reflector, { assertEnabled: on() } as any, o).canActivate(ctx(req))).resolves.toBe(true);
  });
});
