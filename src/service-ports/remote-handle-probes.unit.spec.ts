import { remoteServiceHandle, OwnerPortRemote } from './owner-port-clients';

/** Nest probes every injected provider for lifecycle hooks and a promise `then`; a remote handle must stay inert for those and still proxy real methods. */
const fakeRemote = () => {
  const calls: Array<{ port: string; op: string; input: any }> = [];
  const remote = { call: async (port: string, op: string, input: any) => { calls.push({ port, op, input }); return { ok: true }; } } as unknown as OwnerPortRemote;
  return { remote, calls };
};

describe('remote service handle probes', () => {
  it.each(['onModuleInit', 'onApplicationBootstrap', 'onModuleDestroy', 'beforeApplicationShutdown', 'onApplicationShutdown', 'then', 'toJSON', 'constructor'])('answers undefined for %s and makes no remote call', (name) => {
    const { remote, calls } = fakeRemote();
    const h = remoteServiceHandle(remote, 'catalog') as Record<string, unknown>;
    expect(h[name]).toBeUndefined();
    expect(calls).toHaveLength(0);
  });

  it('answers undefined for a symbol property', () => {
    const { remote } = fakeRemote();
    expect((remoteServiceHandle(remote, 'catalog') as Record<symbol, unknown>)[Symbol.iterator]).toBeUndefined();
  });

  it('a real exposed read still calls the port', async () => {
    const { remote, calls } = fakeRemote();
    const h = remoteServiceHandle(remote, 'catalog') as { search: (q: unknown) => Promise<unknown> };
    await h.search({});
    expect(calls).toHaveLength(1);
    expect(calls[0].op).toBe('read');
    expect(calls[0].input.method).toBe('search');
  });

  it('an unexposed real method is still a typed 501, not undefined', () => {
    const { remote } = fakeRemote();
    const h = remoteServiceHandle(remote, 'catalog') as Record<string, () => unknown>;
    expect(typeof h.somethingNotExposed).toBe('function');
    expect(() => h.somethingNotExposed()).toThrow();
  });

  it('awaiting the handle resolves to the handle itself', async () => {
    const { remote } = fakeRemote();
    const h = remoteServiceHandle(remote, 'catalog');
    await expect(Promise.resolve(h)).resolves.toBe(h);
    expect(await (async () => h)()).toBe(h);
  });
});
