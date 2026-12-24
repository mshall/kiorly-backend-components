/**
 * Storage adapters for the last-known-good (LKG) flag snapshot. The record is the signed snapshot (keys, classes, OFF scopes, gate bits) plus
 * timestamps and a sanitised error string: no secrets, no PHI. The consumer re-verifies the signature on every load, so a tampered store is ignored.
 */
import { randomBytes } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { CACHE_SCHEMA_VERSION, type FlagSnapshotStore, type StoredFlagSnapshot } from './flag-snapshot.types';

/** Cache file path: `KIORLY_FLAGS_CACHE_FILE` (or the legacy `KIORLY_FLAGS_CACHE_PATH`), else `<cwd>/.cache/<fileName>`. */
export function flagSnapshotCacheFile(env: Record<string, string | undefined> = process.env, fileName = 'flag-snapshot.json'): string {
  const configured = (env.KIORLY_FLAGS_CACHE_FILE ?? env.KIORLY_FLAGS_CACHE_PATH)?.trim();
  return configured ? resolve(configured) : resolve(process.cwd(), '.cache', fileName);
}

export function isStoredFlagSnapshot(value: unknown): value is StoredFlagSnapshot {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Record<string, unknown>;
  if (r.schemaVersion !== CACHE_SCHEMA_VERSION) return false;
  if (typeof r.product !== 'string' || !r.product) return false;
  if (r.etag !== null && typeof r.etag !== 'string') return false;
  if (r.payload === null || typeof r.payload !== 'object') return false;
  if (typeof r.fetchedAt !== 'string' || Number.isNaN(Date.parse(r.fetchedAt))) return false;
  if (typeof r.lastAttemptAt !== 'string' || Number.isNaN(Date.parse(r.lastAttemptAt))) return false;
  if (r.lastError !== null && typeof r.lastError !== 'string') return false;
  return true;
}

/** In-memory store for tests and embedders. */
export class MemoryFlagSnapshotStore implements FlagSnapshotStore {
  record: StoredFlagSnapshot | null = null;
  async load(): Promise<StoredFlagSnapshot | null> {
    return this.record ? (JSON.parse(JSON.stringify(this.record)) as StoredFlagSnapshot) : null;
  }
  async save(record: StoredFlagSnapshot): Promise<void> {
    this.record = JSON.parse(JSON.stringify(record)) as StoredFlagSnapshot;
  }
}

/**
 * Atomic file store: writes a mode-0600 temp file in the same directory and renames it over the target, so a crash during a refresh leaves the
 * previous last-known-good copy intact. Errors carry no file content and no path.
 */
export class FileFlagSnapshotStore implements FlagSnapshotStore {
  constructor(readonly filePath: string) {}

  async load(): Promise<StoredFlagSnapshot | null> {
    let raw: string;
    try {
      raw = await readFile(this.filePath, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw new Error('flag snapshot cache is unreadable');
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error('flag snapshot cache is not valid JSON');
    }
    if (!isStoredFlagSnapshot(parsed)) throw new Error('flag snapshot cache has an unexpected shape');
    return parsed;
  }

  async save(record: StoredFlagSnapshot): Promise<void> {
    await mkdir(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      await writeFile(tmp, `${JSON.stringify(record)}\n`, { encoding: 'utf8', mode: 0o600 });
      await rename(tmp, this.filePath);
    } catch {
      await rm(tmp, { force: true }).catch(() => undefined);
      throw new Error('flag snapshot cache could not be written');
    }
  }
}

/** What a product's own table row must be able to give back (names follow the Clinic `KiorlyFlagSnapshot` and the Pharmacy / Lab `FlagSnapshotCache` rows). */
export interface DbSnapshotRow {
  /** The signed snapshot JSON (Clinic `payload`, Pharmacy / Lab `body`). */
  payload: unknown;
  etag: string | null;
  fetchedAt: Date | string | null;
  lastAttemptAt?: Date | string | null;
  lastError?: string | null;
}

export interface DbSnapshotWrite {
  product: string;
  etag: string | null;
  payload: unknown;
  /** `payload.version` as a number (Clinic `version Int`) and as a string (Pharmacy / Lab `version String`). */
  version: number;
  versionText: string;
  fetchedAt: Date;
  lastAttemptAt: Date;
  lastError: string | null;
}

/**
 * Database storage without a schema dependency: the product maps its OWN table with three callbacks (this package never imports a product's Prisma client).
 *
 *   createDbFlagSnapshotStore({
 *     product: 'kiorly-clinic',
 *     find: () => prisma.kiorlyFlagSnapshot.findUnique({ where: { product } }),            // row has payload, etag, fetchedAt, lastAttemptAt, lastError
 *     upsert: (w) => prisma.kiorlyFlagSnapshot.upsert({ where: { product }, create: { ...rowOf(w) }, update: rowOf(w) }),
 *     touch: (p) => prisma.kiorlyFlagSnapshot.updateMany({ where: { product }, data: p }), // optional
 *   })
 *
 * A row without a usable `fetchedAt` is not trusted as an age anchor: `load` then returns null (COLD) rather than inventing one.
 */
export function createDbFlagSnapshotStore(o: {
  product: string;
  find: () => Promise<DbSnapshotRow | null | undefined>;
  upsert: (write: DbSnapshotWrite) => Promise<unknown>;
  touch?: (patch: { fetchedAt?: Date; lastAttemptAt: Date; lastError: string | null }) => Promise<unknown>;
}): FlagSnapshotStore {
  const iso = (v: Date | string | null | undefined): string | null => {
    if (v == null) return null;
    const d = v instanceof Date ? v : new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
  };
  const store: FlagSnapshotStore = {
    async load() {
      const row = await o.find();
      if (!row) return null;
      const fetchedAt = iso(row.fetchedAt);
      if (!fetchedAt) return null;
      return {
        schemaVersion: CACHE_SCHEMA_VERSION,
        product: o.product,
        etag: row.etag ?? null,
        payload: row.payload,
        fetchedAt,
        lastAttemptAt: iso(row.lastAttemptAt) ?? fetchedAt,
        lastError: row.lastError ?? null,
      };
    },
    async save(r) {
      const version = Number((r.payload as { version?: unknown })?.version);
      await o.upsert({
        product: o.product,
        etag: r.etag,
        payload: r.payload,
        version,
        versionText: String((r.payload as { version?: unknown })?.version ?? ''),
        fetchedAt: new Date(r.fetchedAt),
        lastAttemptAt: new Date(r.lastAttemptAt),
        lastError: r.lastError,
      });
    },
  };
  if (o.touch) {
    const touch = o.touch;
    store.touch = async (p) => {
      await touch({ ...(p.fetchedAt ? { fetchedAt: new Date(p.fetchedAt) } : {}), lastAttemptAt: new Date(p.lastAttemptAt), lastError: p.lastError });
    };
  }
  return store;
}
