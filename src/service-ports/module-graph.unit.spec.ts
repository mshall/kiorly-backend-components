import 'reflect-metadata';

/** A cycle between a module file and the module that imports it leaves `undefined` in an @Module imports array, which Nest only reports at app boot. Catch it here, for every load order. */
function walk(root: unknown, seen = new Set<unknown>(), path: string[] = []): string[] {
  const bad: string[] = [];
  const mod = root as { name?: string };
  if (seen.has(root)) return bad;
  seen.add(root);
  const imports: unknown[] = Reflect.getMetadata('imports', root as object) ?? [];
  imports.forEach((m, i) => {
    if (m === undefined || m === null) bad.push(`${[...path, mod.name].join(' > ')} imports[${i}] is ${String(m)}`);
    else { const d = (m as { module?: unknown }).module ?? m; if (typeof d === 'function' || (typeof d === 'object' && d)) bad.push(...walk(d, seen, [...path, mod.name ?? '?'])); }
  });
  return bad;
}

const entries: Array<[string, string, string]> = [
  ['service-ports first', '../service-ports/service-ports-public', 'ServicePortsModule'],
  ['patient first', '../patient/patient-public', 'PatientModule'],
  ['pay first', '../pay/pay-public', 'PayModule'],
  ['engagement first', '../engagement/engagement-public', 'EngagementModule'],
  ['outbox first', '../outbox/outbox-public', 'OutboxModule'],
];

describe('module import graph has no undefined entries (import cycles)', () => {
  for (const [label, file, name] of entries) {
    it(`${label}: every module in every imports array is defined`, () => {
      jest.isolateModules(() => {
        const first = require(file) as Record<string, unknown>;
        const sp = require('../service-ports/service-ports-public') as Record<string, unknown>;
        const roots = [first[name], sp.ServicePortsModule].filter(Boolean);
        expect(roots.length).toBeGreaterThan(0);
        const bad = roots.flatMap((r) => walk(r));
        expect(bad).toEqual([]);
      });
    });
  }
});
