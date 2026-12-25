import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import * as facade from './provider-availability-public';
import * as legacyIndex from './index';

/** W530: the module ships a `<module>-public.ts` façade (the consumers' module-boundary guard requires one per bounded context). */
const EXPECTED_VALUES = [
  'DEFAULT_EXPIRED_AFTER_SECONDS', 'DEFAULT_STALE_AFTER_SECONDS', 'HARD_EXPIRED_AFTER_SECONDS',
  'applyProviderAvailabilitySnapshot', 'emergencyEpochAdvanced', 'evaluateProviderAvailability', 'providerProjectionState',
];

describe('provider-availability public façade', () => {
  it('the module folder contains provider-availability-public.ts', () => {
    expect(readdirSync(__dirname)).toContain('provider-availability-public.ts');
  });

  it('exports exactly the evaluator and projection helpers (no widening, removing one fails)', () => {
    expect(Object.keys(facade).sort()).toEqual([...EXPECTED_VALUES].sort());
    for (const k of EXPECTED_VALUES) expect(facade[k as keyof typeof facade]).toBeDefined();
  });

  it('exposes no internals: no database model, no service, no Prisma name', () => {
    const src = readFileSync(join(__dirname, 'provider-availability-public.ts'), 'utf8');
    expect(src).not.toMatch(/prisma|PrismaService|@nestjs|\.\.\/(?!provider-availability)/i);
  });

  it('the legacy index barrel is the same surface', () => {
    expect(Object.keys(legacyIndex).sort()).toEqual(Object.keys(facade).sort());
  });

  it('the package entry re-exports the façade, not the internals', () => {
    const entry = join(__dirname, '..', 'entry', 'provider-availability-public.ts');
    expect(existsSync(entry)).toBe(true);
    expect(readFileSync(entry, 'utf8')).toContain("'../provider-availability/provider-availability-public'");
  });
});
