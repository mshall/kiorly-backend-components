/**
 * Durable Control Center export artifact bodies (ENT-04 / CLOSE-027).
 *
 * Bodies live in shared object storage under `control-center/exports/` behind the platform `ObjectStore` port:
 * - `local` mode (development): files under STORAGE_LOCAL_DIR, same root as vault uploads.
 * - `s3` mode (`CONTROL_CENTER_EXPORT_STORAGE=s3`, else `STORAGE_MODE=s3`): the S3-compatible bucket (AWS S3 on kx-test, Huawei OBS
 *   through the same port), so every API replica reads the same bodies and a restart loses nothing.
 *
 * Bodies and metadata are AES-256-GCM encrypted before they reach the store (`encryptBytes`). An actor index
 * (`by-actor/<sha256(actor)>/<id>`) lets offboarding drop every body of one principal without scanning all metadata.
 *
 * Fail closed: when the configured store cannot be built or reached, every call throws `ExportStorageUnavailableError`.
 * There is no in-memory fallback in s3 mode.
 */
import { createHash } from 'node:crypto';
import { cfg } from '../common/config';
import { decryptBytes, encryptBytes } from '../common/crypto';
import { ApiError } from '../common/errors';
import { createObjectStoreFromEnv, objectStoreModeFromEnv, ObjectStoreUnavailableError, type ObjectStore } from '../platform/platform-public';
import type { ExportArtifact } from './control-center-export-ttl';

export const CONTROL_CENTER_EXPORT_STORAGE_PREFIX = 'control-center/exports';
export const CONTROL_CENTER_EXPORT_STORAGE_ENV = 'CONTROL_CENTER_EXPORT_STORAGE';
export const CONTROL_CENTER_EXPORT_BUCKET_ENV = 'CONTROL_CENTER_EXPORT_S3_BUCKET';

/** 503 for HTTP callers; the reason is configuration/transport detail only (never artifact content). */
export class ExportStorageUnavailableError extends ApiError {
  constructor(readonly reason: string) {
    super(503, 'EXPORT_STORAGE_UNAVAILABLE', 'Durable export storage is unavailable; no export was stored or served', { reason });
    this.name = 'ExportStorageUnavailableError';
  }
}

export type DurableExportMeta = {
  id: string;
  scope: string;
  actor: string;
  filename: string;
  contentType: string;
  rows: number;
  byteLength: number;
  sizeClass: ExportArtifact['sizeClass'];
  truncated: boolean;
  markets: string[];
  createdAt: string;
  expiresAt: string;
  /** Object key of the body (same shape in local and s3 mode). */
  storageKey: string;
};

const ID_RE = /^cxe_[A-Za-z0-9_-]+$/;

export function exportArtifactStorageKey(id: string): string {
  if (!ID_RE.test(id)) throw new Error('invalid export artifact id');
  return `${CONTROL_CENTER_EXPORT_STORAGE_PREFIX}/${id}`;
}

const actorHash = (actor: string) => createHash('sha256').update(`cc-export-actor|${actor}`).digest('hex').slice(0, 32);
const actorIndexPrefix = (actor: string) => `${CONTROL_CENTER_EXPORT_STORAGE_PREFIX}/by-actor/${actorHash(actor)}/`;

export function exportStorageMode(env: NodeJS.ProcessEnv = process.env): 'local' | 's3' {
  return objectStoreModeFromEnv(env, CONTROL_CENTER_EXPORT_STORAGE_ENV);
}

/** Kept for callers that asked whether bodies are durable: always true now (local disk or shared bucket). */
export function durableExportStorageEnabled(): boolean {
  return true;
}

let override: ObjectStore | null = null;
let cached: { sig: string; store: ObjectStore } | null = null;

/** Test seam: route every export body through this store (e.g. the fake S3 shared by two "replicas"). */
export function setExportObjectStoreForTests(store: ObjectStore | null): void {
  override = store;
  cached = null;
}

export function exportObjectStore(env: NodeJS.ProcessEnv = process.env): ObjectStore {
  if (override) return override;
  const sig = [exportStorageMode(env), env.OBJECT_STORE_PROVIDER, env[CONTROL_CENTER_EXPORT_BUCKET_ENV], env.OBJECT_STORE_BUCKET, env.S3_UPLOAD_BUCKET,
    env.OBJECT_STORE_REGION, env.AWS_REGION, env.OBJECT_STORE_ENDPOINT, cfg().storageLocalDir].join('|');
  if (cached?.sig === sig) return cached.store;
  try {
    const store = createObjectStoreFromEnv(env, { modeEnv: CONTROL_CENTER_EXPORT_STORAGE_ENV, bucketEnv: CONTROL_CENTER_EXPORT_BUCKET_ENV, localDir: cfg().storageLocalDir });
    cached = { sig, store };
    return store;
  } catch (e) {
    throw new ExportStorageUnavailableError(e instanceof ObjectStoreUnavailableError ? e.reason : 'store configuration invalid');
  }
}

async function guarded<T>(fn: (store: ObjectStore) => Promise<T>): Promise<T> {
  const store = exportObjectStore();
  try {
    return await fn(store);
  } catch (e) {
    if (e instanceof ExportStorageUnavailableError) throw e;
    throw new ExportStorageUnavailableError(e instanceof ObjectStoreUnavailableError ? e.reason : (e as Error).message.slice(0, 120));
  }
}

const metaKey = (id: string) => `${exportArtifactStorageKey(id)}.meta.json`;
const bodyKey = (id: string) => `${exportArtifactStorageKey(id)}.body`;

/** Write body + metadata + actor index. Throws (fail closed) when the store is unavailable; the caller must not hand out a token. */
export async function writeDurableExportArtifact(art: ExportArtifact): Promise<DurableExportMeta> {
  const storageKey = exportArtifactStorageKey(art.id);
  const meta: DurableExportMeta = {
    id: art.id,
    scope: art.scope,
    actor: art.actor,
    filename: art.filename,
    contentType: art.contentType,
    rows: art.rows,
    byteLength: art.byteLength,
    sizeClass: art.sizeClass,
    truncated: art.truncated,
    markets: [...art.markets],
    createdAt: art.createdAt.toISOString(),
    expiresAt: art.expiresAt.toISOString(),
    storageKey,
  };
  await guarded(async (s) => {
    await s.put(bodyKey(art.id), encryptBytes(Buffer.from(art.body, 'utf8')));
    await s.put(metaKey(art.id), encryptBytes(Buffer.from(JSON.stringify(meta), 'utf8')));
    await s.put(`${actorIndexPrefix(art.actor)}${art.id}`, Buffer.alloc(0));
  });
  return meta;
}

function decodeMeta(buf: Buffer): DurableExportMeta | null {
  for (const attempt of [() => decryptBytes(buf).toString('utf8'), () => buf.toString('utf8')]) {
    try {
      const m = JSON.parse(attempt()) as DurableExportMeta;
      if (m && typeof m.id === 'string') return m;
    } catch { /* try the next encoding (pre-CLOSE-027 local meta was plain JSON) */ }
  }
  return null;
}

/** null = no such artifact (missing or unreadable). Store outage throws ExportStorageUnavailableError. */
export async function readDurableExportArtifact(id: string): Promise<ExportArtifact | null> {
  if (!ID_RE.test(id)) return null;
  return guarded(async (s) => {
    const [m, b] = await Promise.all([s.get(metaKey(id)), s.get(bodyKey(id))]);
    if (!m || !b) return null;
    const meta = decodeMeta(m);
    if (meta?.id !== id || typeof meta.expiresAt !== 'string') return null;
    let body: string;
    try { body = decryptBytes(b).toString('utf8'); } catch { return null; }
    return {
      id: meta.id,
      scope: meta.scope,
      actor: meta.actor,
      filename: meta.filename,
      contentType: meta.contentType,
      body,
      rows: meta.rows,
      byteLength: meta.byteLength,
      sizeClass: meta.sizeClass,
      truncated: !!meta.truncated,
      markets: Array.isArray(meta.markets) ? [...meta.markets] : [],
      createdAt: new Date(meta.createdAt),
      expiresAt: new Date(meta.expiresAt),
    };
  });
}

/** Cheap existence check used to revalidate an L1 cache hit (another replica may have revoked it). */
export async function durableExportExists(id: string): Promise<boolean> {
  if (!ID_RE.test(id)) return false;
  return guarded((s) => s.exists(bodyKey(id)));
}

export async function deleteDurableExportArtifact(id: string, actor?: string | null): Promise<boolean> {
  if (!ID_RE.test(id)) return false;
  return guarded(async (s) => {
    const had = await s.exists(bodyKey(id));
    let owner = actor ?? null;
    if (!owner) {
      const m = await s.get(metaKey(id));
      owner = m ? decodeMeta(m)?.actor ?? null : null;
    }
    await s.delete(bodyKey(id));
    await s.delete(metaKey(id));
    if (owner) await s.delete(`${actorIndexPrefix(owner)}${id}`);
    return had;
  });
}

/** Drop every durable artifact of one actor (offboard / seat revoke), across replicas and restarts. */
export async function deleteDurableExportArtifactsForActor(actor: string): Promise<number> {
  if (!actor) return 0;
  const keys = await guarded((s) => s.list(actorIndexPrefix(actor)));
  let n = 0;
  for (const k of keys) {
    const id = k.slice(k.lastIndexOf('/') + 1);
    if (await deleteDurableExportArtifact(id, actor)) n += 1;
    else await guarded((s) => s.delete(k));
  }
  return n;
}

/** Test helper — wipe the export prefix of the configured store. */
export async function clearDurableExportArtifactsForTests(): Promise<void> {
  const keys = await guarded((s) => s.list(`${CONTROL_CENTER_EXPORT_STORAGE_PREFIX}/`));
  await guarded(async (s) => { for (const k of keys) await s.delete(k); });
}
