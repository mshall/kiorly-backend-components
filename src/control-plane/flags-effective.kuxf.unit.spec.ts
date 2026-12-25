import { FLAG_CATALOGUE, KIORLY_OWN_FLAGS } from './flag-catalogue';
import { ControlPlaneController } from './control-plane.controller';

/**
 * W404: the public `GET /flags/effective` answer (web/mobile gating) carries the KUXF kill switches. They are product `all`, class Module, default ON, no launch lock
 * (contracts 2.15.0), so the Kiorly-own filter alone dropped them and the apps' switches could not be operated. Absent or true = ON for the apps; only false turns off.
 */
const APP_KEYS = ['kuxf.deep_links', 'kuxf.barcode', 'kuxf.offline'] as const;

function controller(off: ReadonlySet<string> = new Set()) {
  const flags = {
    evaluate: async (key: string) => (off.has(key) ? { effective: false, reason: 'OFF', scope: 'GLOBAL' } : { effective: true, reason: 'ON', scope: undefined }),
    currentVersion: async () => 7,
  };
  return new ControlPlaneController(flags as never, {} as never);
}

describe('GET /flags/effective carries the kuxf.* kill switches', () => {
  it('the catalogue defines each as Module, default ON, with no launch lock and no gate (so the switch is operable and never MFA-gated)', () => {
    for (const k of APP_KEYS) {
      const d = FLAG_CATALOGUE.find((f) => f.key === k);
      expect(d).toBeDefined();
      expect(d).toMatchObject({ product: 'all', class: 'MODULE' });
      expect(d!.launchLocked ?? false).toBe(false);
      expect(d!.gateHint).toBeUndefined();
      expect(d!.scopes).toEqual(expect.arrayContaining(['GLOBAL', 'MARKET', 'ORG']));
    }
  });

  it('each key is present and enabled by default', async () => {
    const r = await controller().effective('EG');
    for (const k of APP_KEYS) expect(r.flags[k]).toMatchObject({ enabled: true });
  });

  it('an admin OFF turns that key false and changes nothing else in the answer', async () => {
    const base = (await controller().effective('EG')).flags;
    for (const k of APP_KEYS) {
      const r = (await controller(new Set([k])).effective('EG')).flags;
      expect(r[k]).toMatchObject({ enabled: false, scope: 'GLOBAL' });
      expect({ ...r, [k]: base[k] }).toEqual(base);
    }
  });

  it('serves the Kiorly-own flags unchanged and adds only non-locked kuxf.* Module keys (never a launch-locked or gated flag)', async () => {
    const keys = Object.keys((await controller().effective('EG')).flags);
    const extra = keys.filter((k) => !KIORLY_OWN_FLAGS.includes(k));
    expect(KIORLY_OWN_FLAGS.every((k) => keys.includes(k))).toBe(true);
    expect(extra.length).toBeGreaterThanOrEqual(APP_KEYS.length);
    for (const k of extra) {
      const d = FLAG_CATALOGUE.find((f) => f.key === k)!;
      expect(k.startsWith('kuxf.')).toBe(true);
      expect(d.class).toBe('MODULE');
      expect(d.launchLocked ?? false).toBe(false);
    }
  });
});

describe('the three app kill switches are defined by the platform itself', () => {
  const load = (withoutContractsKuxf: boolean) => {
    let mod: typeof import('./flag-catalogue') | undefined;
    jest.isolateModules(() => {
      if (withoutContractsKuxf) {
        jest.doMock('@kiorly/contracts', () => {
          const real = jest.requireActual('@kiorly/contracts');
          return { ...real, FLAG_CATALOGUE: (real.FLAG_CATALOGUE as any[]).filter((f) => !String(f.key).startsWith('kuxf.')) };
        });
      }
      mod = require('./flag-catalogue');
    });
    jest.dontMock('@kiorly/contracts');
    return mod!;
  };

  it('a consumer whose contracts has no kuxf.* keys (older than 2.6.0) still serves deep_links, barcode and offline', () => {
    const m = load(true);
    expect(m.KUXF_KILL_SWITCH_FLAGS.sort()).toEqual([...APP_KEYS].sort());
    for (const k of APP_KEYS) expect(m.FLAG_CATALOGUE.find((f) => f.key === k)).toMatchObject({ product: 'all', class: 'MODULE', dependsOn: [] });
  });

  it('the local definition equals the contracts definition (same product, class, scopes, dependencies, lock, text) so the two never drift', () => {
    const contracts = (jest.requireActual('@kiorly/contracts').FLAG_CATALOGUE as any[]).filter((f) => APP_KEYS.includes(f.key));
    expect(contracts.map((c) => c.key).sort()).toEqual([...APP_KEYS].sort());
    const cat = load(false).FLAG_CATALOGUE;
    for (const c of contracts) {
      const d = cat.find((f) => f.key === c.key)!;
      expect({ product: d.product, class: d.class, scopes: [...d.scopes].sort(), dependsOn: d.dependsOn, locked: d.launchLocked ?? false, gate: d.gateHint ?? null, whenOff: d.whenOff })
        .toEqual({ product: c.product, class: 'MODULE', scopes: c.scopes.map((x: string) => x.toUpperCase()).sort(), dependsOn: c.dependsOn, locked: Boolean(c.launchLocked), gate: c.gate ?? null, whenOff: c.whenOff });
    }
  });
});

