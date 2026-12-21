import { SERVICE_HANDLE_EXPOSURE, MARKETPLACE_LOCAL_ONLY_HANDLES } from './owner-port-catalogue';
import { OwnerPortRemote, remoteServiceHandle } from './owner-port-clients';
import { OwnerPortHandlers } from './owner-port-handlers';
import { SVC } from '../common/ports/service-handles';
import { VERSIONED_CONFIG } from '../common/ports/versioned-config.port';
import { PortError } from './port-contract';

/** Every marketplace-owned handle the provider bridge stands in for (apps/api/src/marketplace-bridge/marketplace-handles.ts in kiorly-provider-services). */
const PROVIDER_BRIDGE_STUBS = ['availability', 'passportLaunch', 'trust', 'feedback', 'surgicalCare', 'records', 'configReaders', 'policyNow', 'fraudScorer', 'versionedConfig'];

describe('marketplace-owned handles over the signed port', () => {
  it('catalogue completeness: every bridge stub is exposed or explicitly local-only', () => {
    for (const k of PROVIDER_BRIDGE_STUBS) {
      const exposed = SERVICE_HANDLE_EXPOSURE[k]?.zone === 'MARKETPLACE';
      expect([k, exposed || MARKETPLACE_LOCAL_ONLY_HANDLES.includes(k)]).toEqual([k, true]);
    }
    for (const k of MARKETPLACE_LOCAL_ONLY_HANDLES) expect(SERVICE_HANDLE_EXPOSURE[k]).toBeUndefined();
  });

  it('every exposed marketplace handle resolves to a real SVC token, and VERSIONED_CONFIG is the same symbol as SVC.versionedConfig', () => {
    for (const [k, ex] of Object.entries(SERVICE_HANDLE_EXPOSURE)) if (ex.zone === 'MARKETPLACE') expect(typeof (SVC as Record<string, unknown>)[k]).toBe('symbol');
    expect(VERSIONED_CONFIG).toBe(SVC.versionedConfig);
  });

  it('commands carry a business key; the same call replays, a different call does not', () => {
    const w = SERVICE_HANDLE_EXPOSURE.trust.wire!.complain;
    const a = w(['s1', { category: 'RUDE', body: 'x' }]).businessKey, b = w(['s1', { category: 'RUDE', body: 'x' }]).businessKey, c = w(['s1', { category: 'RUDE', body: 'y' }]).businessKey;
    expect(a).toBe(b); expect(a).not.toBe(c);
    for (const [k, ex] of Object.entries(SERVICE_HANDLE_EXPOSURE)) if (ex.zone === 'MARKETPLACE') for (const m of ex.command) expect([k, m, typeof ex.wire?.[m]]).toEqual([k, m, 'function']);
  });

  it('remote client: a read and a keyed command go to service-handle-marketplace; an unreachable marketplace rejects (fail closed, no default value)', async () => {
    const calls: Array<{ port: string; op: string; input: any; key?: string }> = [];
    const up = { call: async (port: string, op: string, input: any, key?: string) => { calls.push({ port, op, input, key }); return { ok: true }; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'availability') as { assertBookingOpen(m: string): Promise<unknown> };
    await h.assertBookingOpen('EG');
    expect(calls[0]).toMatchObject({ port: 'service-handle-marketplace', op: 'read', input: { key: 'availability', method: 'assertBookingOpen' } });
    await (remoteServiceHandle(up, 'trust') as { complain(s: string, i: unknown): Promise<unknown> }).complain('s1', { category: 'RUDE', body: 'x' });
    expect(calls[1]).toMatchObject({ port: 'service-handle-marketplace', op: 'command' });
    expect(calls[1].key).toMatch(/^handle:trust.complain:trust-complain:/);
    const down = { call: async () => { throw new PortError(503, 'PORT_NETWORK'); } } as unknown as OwnerPortRemote;
    await expect((remoteServiceHandle(down, 'availability') as { publicDecision(m: string): Promise<unknown> }).publicDecision('EG')).rejects.toBeDefined();
    await expect((remoteServiceHandle(down, 'versionedConfig') as { resolve(k: string): Promise<unknown> }).resolve('pay')).rejects.toBeDefined();
  });

  it('feedback.registerGuard (a callback) is a local no-op on the remote client, never a wire call or a 501', async () => {
    const calls: unknown[] = [];
    const up = { call: async (...a: unknown[]) => { calls.push(a); return {}; } } as unknown as OwnerPortRemote;
    const h = remoteServiceHandle(up, 'feedback') as { registerGuard(fn: () => void): unknown };
    expect(h.registerGuard(() => undefined)).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('callee side: the marketplace serves an exposed read over the registry, refuses an unexposed method and a command on the read op', async () => {
    const registered = new Map<string, (i: any) => Promise<unknown>>();
    const registry = { register: (port: string, op: string, fn: (i: any) => Promise<unknown>) => registered.set(`${port}.${op}`, fn) };
    const availability = { assertBookingOpen: jest.fn(async () => undefined), hidden: jest.fn() };
    const prev = process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE; process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE = 'true';
    try {
      new OwnerPortHandlers(registry as never, { get: (t: unknown) => (t === SVC.availability ? availability : undefined) } as never).onModuleInit();
      const read = registered.get('service-handle-marketplace.read')!;
      await read({ key: 'availability', method: 'assertBookingOpen', args: ['EG'] });
      expect(availability.assertBookingOpen).toHaveBeenCalledWith('EG');
      await expect(read({ key: 'availability', method: 'hidden', args: [] })).rejects.toBeDefined();
      await expect(read({ key: 'trust', method: 'complain', args: ['s', {}] })).rejects.toBeDefined(); // a command is not a read
    } finally { if (prev === undefined) delete process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE; else process.env.SEPARATION_PORT_SERVICE_HANDLE_MARKETPLACE_SERVE = prev; }
  });
});
