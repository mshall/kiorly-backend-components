import fs from 'node:fs';
import path from 'node:path';

/**
 * Consumer-provided inputs. Three tables are derived from the consuming service's own schema and module tree (which Prisma model lives in which
 * database, which AppModule root belongs to which zone, which cross-zone Nest dependencies a service still needs). They are NOT part of this package:
 * a schema or module change in a consumer must never need a package release. The consumer generates them as JSON and points the package at them.
 *
 *   KIORLY_CONSUMER_INPUTS_DIR   directory holding the three files (absolute, or relative to the working directory);
 *                                default: <cwd>/boundaries/generated
 *   model-databases.json         { "<PrismaModel>": "MARKETPLACE" | "PROVIDER" | "PLATFORM" | "ALL" }
 *   module-zones.json            { "<RootModuleClass>": { "dir": string, "zone": "MARKETPLACE" | "PROVIDER" | "ADMIN" | "SHARED" | "UNCLASSIFIED" } }
 *   service-dependencies.json    { "marketplace": [{ "module": string, "reason": string }], "provider": [...], "admin"?: [...] }  (`admin` is optional: absent = none)
 *
 * The files are read lazily on first use, so a process that never touches them (a plain library import) needs none of them.
 * A missing or malformed file fails with the path and the variable to set; nothing falls back to a built-in table.
 */
export type Zone = 'MARKETPLACE' | 'PROVIDER' | 'ADMIN' | 'SHARED' | 'UNCLASSIFIED';
export type DatabaseName = 'MARKETPLACE' | 'PROVIDER' | 'PLATFORM';

export const CONSUMER_INPUTS_ENV = 'KIORLY_CONSUMER_INPUTS_DIR';
let configuredDir: string | undefined;
/** Programmatic alternative to the environment variable (tests, composition roots). Resets the cache. */
export function configureConsumerInputs(dir: string | undefined): void { configuredDir = dir; cache.clear(); }
export function consumerInputsDir(): string {
  return path.resolve(configuredDir ?? process.env[CONSUMER_INPUTS_ENV] ?? path.join(process.cwd(), 'boundaries', 'generated'));
}

const cache = new Map<string, unknown>();
export function loadConsumerInput<T>(name: 'model-databases' | 'module-zones' | 'service-dependencies'): T {
  const file = path.join(consumerInputsDir(), `${name}.json`);
  if (cache.has(file)) return cache.get(file) as T;
  let parsed: unknown;
  try { parsed = JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (e) { throw new Error(`consumer input ${name}.json is missing or invalid at ${file} (set ${CONSUMER_INPUTS_ENV}): ${(e as Error).message}`); }
  cache.set(file, parsed);
  return parsed as T;
}

/** A read-only record that loads its JSON on first access, so the exported constants keep their shape without a load-time file read. */
function lazyRecord<T extends object>(get: () => T): Readonly<T> {
  return new Proxy({} as T, {
    get: (_t, k) => (get() as Record<PropertyKey, unknown>)[k],
    has: (_t, k) => k in get(),
    ownKeys: () => Reflect.ownKeys(get()),
    getOwnPropertyDescriptor: (_t, k) => { const d = Reflect.getOwnPropertyDescriptor(get(), k); return d && { ...d, configurable: true }; },
    set: () => false,
    deleteProperty: () => false,
  });
}

/** Which database owns each Prisma model (ALL = replicated kernel table, one copy per database). */
export const MODEL_DATABASE: Readonly<Record<string, DatabaseName | 'ALL'>> = lazyRecord(() => loadConsumerInput<Record<string, DatabaseName | 'ALL'>>('model-databases'));
/** AppModule root class name to its directory and zone. A class missing from the table is treated as SHARED. */
export const ROOT_MODULE_ZONES: Readonly<Record<string, { dir: string; zone: Zone }>> = lazyRecord(() => loadConsumerInput<Record<string, { dir: string; zone: Zone }>>('module-zones'));
/** Other-zone roots a service still needs for Nest DI; each entry is a measured hidden coupling and the list only shrinks. */
type DependencyRoot = { module: string; reason: string };
export const DEPENDENCY_ROOTS: Readonly<Record<'marketplace' | 'provider', ReadonlyArray<DependencyRoot>> & { admin?: ReadonlyArray<DependencyRoot> }> = lazyRecord(() => loadConsumerInput<Record<'marketplace' | 'provider', DependencyRoot[]> & { admin?: DependencyRoot[] }>('service-dependencies'));
