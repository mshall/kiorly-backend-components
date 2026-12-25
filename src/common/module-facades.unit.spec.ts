import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';

/**
 * W530: the package-side twin of the consumers' module-boundary guard. A consumer scans the shipped sources and refuses a platform version when
 * (1) a bounded context has no `<module>/<module>-public.ts` façade, or (2) one module imports another module's internals instead of its `-public` file.
 * Both broke the Marketplace on every version from 0.19.0 (provider-availability, country-policy, Pay and wallet-issuance imports); this spec fails here first.
 * Same exclusions as the consumer guard: the shared kernel (`common`, `prisma`), `health`, `ops`, `webhooks`, and the package-only folders (`entry`, `test-kit`).
 */
const SRC = resolve(__dirname, '..');
const SHARED = new Set(['common', 'prisma']);
const NO_FACADE_REQUIRED = new Set(['health', 'ops', 'webhooks', 'phase2']);
const PACKAGE_ONLY = new Set(['entry', 'test-kit']);
const FACADE: Record<string, string> = { 'kiorly-link': 'kiorly-public.ts' }; // keeps its own facade name

const topDirs = readdirSync(SRC).filter((d) => statSync(join(SRC, d)).isDirectory() && !PACKAGE_ONLY.has(d));
const files = (dir: string): string[] => readdirSync(dir).flatMap((f) => {
  const p = join(dir, f);
  return statSync(p).isDirectory() ? files(p) : p.endsWith('.ts') && !p.endsWith('.spec.ts') ? [p] : [];
});
const importsOf = (f: string) => [...readFileSync(f, 'utf8').matchAll(/(?:from|import)\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);

describe('module façades (consumer module-boundary guard, package side)', () => {
  it('every bounded context ships its <module>-public.ts', () => {
    const missing = topDirs.filter((m) => !SHARED.has(m) && !NO_FACADE_REQUIRED.has(m) && !readdirSync(join(SRC, m)).includes(FACADE[m] ?? `${m}-public.ts`));
    expect(missing).toEqual([]);
  });

  it('cross-module imports go through the other module\'s -public file only', () => {
    const violations: string[] = [];
    for (const m of topDirs) {
      for (const f of files(join(SRC, m))) {
        for (const spec of importsOf(f).filter((s) => s.startsWith('.'))) {
          const rel = relative(SRC, resolve(dirname(f), spec));
          if (rel.startsWith('..')) continue;
          const tmod = rel.split(sep)[0];
          if (tmod === m || SHARED.has(tmod) || PACKAGE_ONLY.has(tmod) || !rel.includes(sep)) continue;
          if (!/-public$/.test(rel.split(sep).pop()!)) violations.push(`${relative(SRC, f)} -> ${spec}`);
        }
      }
    }
    expect(violations).toEqual([]);
  });
});
