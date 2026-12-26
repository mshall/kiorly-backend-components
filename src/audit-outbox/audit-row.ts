import { randomBytes } from 'node:crypto';
import { ActorAuditRow, AUDIT_ACTOR_ROW_COLUMNS, AUDIT_ROW_COLUMNS, AuditProfileName, AuditRow, DEFAULT_AUDIT_PROFILE } from './audit-event.contract';

export interface ToAuditRowOptions {
  /** Id source when the caller gave none (default: a cuid-shaped random id). */
  newId?: () => string;
  /** Clock when the caller gave no createdAt. */
  now?: () => Date;
  /** Prisma null sentinels (Prisma.DbNull, Prisma.JsonNull, Prisma.AnyNull) that mean SQL/JSON null for `metadata`. */
  nullSentinels?: readonly unknown[];
  /** Row shape: "tenant" (default, the 11-column Clinic shape) or "actor" (the 7-column Marketplace shape). */
  profile?: AuditProfileName;
}

/** cuid-shaped id: 'c' + time (base36) + 16 random hex chars. Unique by randomness; the shape is not relied on anywhere. */
export const newAuditId = (): string => `c${Date.now().toString(36)}${randomBytes(8).toString('hex')}`;

const RELATIONS: Record<string, string> = { tenant: 'tenantId', actor: 'actorId', clinic: 'clinicId' };
const KNOWN_ACTOR = new Set<string>(AUDIT_ACTOR_ROW_COLUMNS);
const KNOWN = new Set<string>([...AUDIT_ROW_COLUMNS, ...Object.keys(RELATIONS)]);

function relationId(key: string, v: unknown): string | null {
  if (v === null || v === undefined) return null;
  const c = (v as { connect?: { id?: unknown } }).connect;
  const keys = v && typeof v === 'object' ? Object.keys(v as object) : [];
  if (keys.length === 1 && keys[0] === 'connect' && c && typeof c.id === 'string') return c.id;
  throw new Error(`audit row: relation "${key}" must be { connect: { id } }; create and connectOrCreate are not supported`);
}

function scalar(data: Record<string, unknown>, col: string): string | null {
  const v = data[col];
  if (v === undefined || v === null) return null;
  if (typeof v !== 'string') throw new Error(`audit row: ${col} must be a string`);
  return v;
}

/**
 * The row an `auditLog.create({ data })` would store: the caller's `id` and `createdAt` are KEPT when given (the owner must see the same values,
 * so ids stored elsewhere and the read-time chain stay valid), filled only when absent; `undefined` becomes `null` as the column defaults do.
 * Unknown keys throw (a column added to the model must be added to the contract, never silently dropped). Pure: no I/O.
 */
export function toAuditRow(data: Record<string, unknown>, opts?: ToAuditRowOptions & { profile?: 'tenant' }): AuditRow;
export function toAuditRow(data: Record<string, unknown>, opts: ToAuditRowOptions & { profile: 'actor' }): ActorAuditRow;
export function toAuditRow(data: Record<string, unknown>, opts?: ToAuditRowOptions): AuditRow | ActorAuditRow;
export function toAuditRow(data: Record<string, unknown>, opts: ToAuditRowOptions = {}): AuditRow | ActorAuditRow {
  if (!data || typeof data !== 'object') throw new Error('audit row: data must be an object');
  const actorProfile = (opts.profile ?? DEFAULT_AUDIT_PROFILE) === 'actor';
  for (const k of Object.keys(data)) if (!(actorProfile ? KNOWN_ACTOR : KNOWN).has(k)) throw new Error(`audit row: unknown field "${k}"`);
  const idIn = data.id;
  if (idIn !== undefined && (typeof idIn !== 'string' || idIn.trim() === '')) throw new Error('audit row: id must be a non-empty string');
  const id = (idIn as string | undefined) ?? (opts.newId ?? newAuditId)();
  let createdAt: Date;
  const c = data.createdAt;
  if (c === undefined) createdAt = (opts.now ?? (() => new Date()))();
  else if (c instanceof Date) createdAt = new Date(c.getTime());
  else if (typeof c === 'string') createdAt = new Date(c);
  else throw new Error('audit row: createdAt must be a Date or an ISO string');
  if (Number.isNaN(createdAt.getTime())) throw new Error('audit row: createdAt is not a valid date');

  let metadata: unknown = data.metadata;
  if (metadata === undefined || (opts.nullSentinels ?? []).includes(metadata)) metadata = null;
  else if (metadata !== null) {
    const json = JSON.stringify(metadata); // plain JSON, as the database stores it (Dates become ISO strings)
    metadata = json === undefined ? null : JSON.parse(json);
  }
  if (actorProfile) {
    const actor = scalar(data, 'actor'); const action = scalar(data, 'action'); const resource = scalar(data, 'resource');
    if (!actor) throw new Error('audit row: actor is required');
    if (!action) throw new Error('audit row: action is required');
    if (!resource) throw new Error('audit row: resource is required');
    return { id, actor, action, resource, resourceId: scalar(data, 'resourceId'), metadata, createdAt };
  }

  const pick = (col: 'tenantId' | 'actorId' | 'clinicId'): string | null => {
    const rel = Object.entries(RELATIONS).find(([, s]) => s === col)![0];
    if (data[col] !== undefined && data[rel] !== undefined) throw new Error(`audit row: both ${col} and ${rel} given`);
    return data[rel] !== undefined ? relationId(rel, data[rel]) : scalar(data, col);
  };
  const tenantId = pick('tenantId');
  if (!tenantId) throw new Error('audit row: tenantId is required');
  const action = scalar(data, 'action'); const resource = scalar(data, 'resource');
  if (!action) throw new Error('audit row: action is required');
  if (!resource) throw new Error('audit row: resource is required');

  return {
    id, tenantId, actorId: pick('actorId'), clinicId: pick('clinicId'), action, resource,
    resourceId: scalar(data, 'resourceId'), patientId: scalar(data, 'patientId'), patientMrn: scalar(data, 'patientMrn'), metadata, createdAt,
  };
}
