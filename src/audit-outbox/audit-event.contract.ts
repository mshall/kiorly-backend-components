import type { DatabaseName } from '../common/consumer-inputs';
import { AUDIT_RECORDED_EVENT } from '../common/audit-events';

/**
 * Audit outbox event contract (P12-19, PR A). The audit write of a service that does not own the audit table becomes one outbox row
 * in the caller's own transaction; the owner applies it idempotently with the SAME id and createdAt. A change to this shape is a major version.
 * Pure types and functions: no Prisma, no Nest, no database.
 */

/** Cross-database event type (must start with "xdb."): delivered by CrossDbEvents to the subscriber of the owner database. One literal in common/audit-events, shared with the P12-30 owner chain drain gate. */
export { AUDIT_RECORDED_EVENT };
export const AUDIT_AGGREGATE_TYPE = 'AuditLog';
export const AUDIT_EVENT_VERSION = 1;
/** Default logical consumer name of the owner side (unique key of the inbox is consumer + event id). */
export const AUDIT_OWNER_CONSUMER = 'audit-owner';

/** Every column of the audit row, in the order of the Clinic `AuditLog` model. A column added there must be added here (parity test in the consumer). */
export const AUDIT_ROW_COLUMNS = ['id', 'tenantId', 'actorId', 'clinicId', 'action', 'resource', 'resourceId', 'patientId', 'patientMrn', 'metadata', 'createdAt'] as const;
export type AuditRowColumn = (typeof AUDIT_ROW_COLUMNS)[number];

/**
 * Actor profile (W833): the standalone Marketplace `AuditLog` has 7 columns, no tenant and no foreign key. The profile is chosen by configuration
 * (`AUDIT_OUTBOX_PROFILE` or the `profile` option); the default is `tenant` (the 11-column Clinic shape), so nothing changes unless a consumer asks.
 * The event type and version stay as they are: the wire carries `profile` only for a non-default profile, so a `tenant` event is byte-identical to before.
 */
export type AuditProfileName = 'tenant' | 'actor';
export const DEFAULT_AUDIT_PROFILE: AuditProfileName = 'tenant';
export const AUDIT_ACTOR_ROW_COLUMNS = ['id', 'actor', 'action', 'resource', 'resourceId', 'metadata', 'createdAt'] as const;
export type AuditActorRowColumn = (typeof AUDIT_ACTOR_ROW_COLUMNS)[number];
/** The single log of the actor profile (no tenant): the constant used as the outbox aggregate id. Ordering is never relied on (spike E2d'). */
export const AUDIT_ACTOR_AGGREGATE_ID = 'kiorly';

export interface AuditProfile {
  name: AuditProfileName;
  columns: readonly string[];
  requiredStrings: readonly string[];
  nullableStrings: readonly string[];
}
export const AUDIT_PROFILES: Record<AuditProfileName, AuditProfile> = {
  tenant: { name: 'tenant', columns: AUDIT_ROW_COLUMNS, requiredStrings: ['id', 'tenantId', 'action', 'resource'], nullableStrings: ['actorId', 'clinicId', 'resourceId', 'patientId', 'patientMrn'] },
  actor: { name: 'actor', columns: AUDIT_ACTOR_ROW_COLUMNS, requiredStrings: ['id', 'actor', 'action', 'resource'], nullableStrings: ['resourceId'] },
};
/** undefined or empty means the default. Anything else that is not a profile name throws: a typo must not silently pick the other shape. */
export function resolveAuditProfile(raw: string | undefined | null): AuditProfileName {
  const v = (raw ?? '').trim().toLowerCase();
  if (v === '') return DEFAULT_AUDIT_PROFILE;
  if (v === 'tenant' || v === 'actor') return v;
  throw new Error(`audit profile must be "tenant" or "actor", got "${String(raw)}"`);
}

export type AuditJson = unknown;

/** The audit row as a service sees it (what `auditLog.create` returns). */
export interface AuditRow {
  id: string;
  tenantId: string;
  actorId: string | null;
  clinicId: string | null;
  action: string;
  resource: string;
  resourceId: string | null;
  patientId: string | null;
  patientMrn: string | null;
  metadata: AuditJson | null;
  createdAt: Date;
}

/** The actor-profile audit row (Marketplace shape, 7 columns). */
export interface ActorAuditRow {
  id: string;
  actor: string;
  action: string;
  resource: string;
  resourceId: string | null;
  metadata: AuditJson | null;
  createdAt: Date;
}
export type AnyAuditRow = AuditRow | ActorAuditRow;

/** The audit row on the wire: createdAt is an ISO string (JSON has no Date). */
export type AuditRowWire = Omit<AuditRow, 'createdAt'> & { createdAt: string };
export type ActorAuditRowWire = Omit<ActorAuditRow, 'createdAt'> & { createdAt: string };
export interface AuditEventData { v: typeof AUDIT_EVENT_VERSION; row: AuditRowWire; profile?: 'tenant' }
export interface ActorAuditEventData { v: typeof AUDIT_EVENT_VERSION; row: ActorAuditRowWire; profile: 'actor' }

export class AuditEventInvalidError extends Error {
  readonly code = 'AUDIT_EVENT_INVALID';
  constructor(message: string) { super(`audit event invalid: ${message}`); this.name = 'AuditEventInvalidError'; }
}

/** One audit id is one event: a retried business transaction cannot publish the same audit row twice. */
export const auditDedupeKey = (id: string): string => `audit:${id}`;

export function toWire(row: AuditRow): AuditRowWire;
export function toWire(row: ActorAuditRow): ActorAuditRowWire;
export function toWire(row: AnyAuditRow): AuditRowWire | ActorAuditRowWire {
  return { ...row, createdAt: row.createdAt.toISOString() } as AuditRowWire | ActorAuditRowWire;
}

export function toEventData(row: AuditRow, profile?: 'tenant'): AuditEventData;
export function toEventData(row: ActorAuditRow, profile: 'actor'): ActorAuditEventData;
export function toEventData(row: AnyAuditRow, profile: AuditProfileName = DEFAULT_AUDIT_PROFILE): AuditEventData | ActorAuditEventData {
  if (profile === 'actor') return { v: AUDIT_EVENT_VERSION, row: toWire(row as ActorAuditRow), profile: 'actor' };
  return { v: AUDIT_EVENT_VERSION, row: toWire(row as AuditRow) };
}

/** The outbox aggregate id of a row: the tenant for the tenant profile, the single-log constant for the actor profile. */
export function auditAggregateId(row: AnyAuditRow, profile: AuditProfileName = DEFAULT_AUDIT_PROFILE): string {
  return profile === 'actor' ? AUDIT_ACTOR_AGGREGATE_ID : (row as AuditRow).tenantId;
}

/**
 * Validate an event payload at the owner. Rejects (throws, never returns a partial row): a missing or blank required string, an unusable createdAt,
 * an unknown version, an unknown or missing column, and a payload whose profile is not the one the owner expects (default `tenant`; a payload with no
 * `profile` field is `tenant`). A poison payload is therefore retried and surfaced by the outbox, never skipped.
 */
export function parseAuditEvent(data: unknown): AuditRow;
export function parseAuditEvent(data: unknown, profile: 'tenant'): AuditRow;
export function parseAuditEvent(data: unknown, profile: 'actor'): ActorAuditRow;
export function parseAuditEvent(data: unknown, profile?: AuditProfileName): AnyAuditRow;
export function parseAuditEvent(data: unknown, expected: AuditProfileName = DEFAULT_AUDIT_PROFILE): AnyAuditRow {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AuditEventInvalidError('payload is not an object');
  const d = data as Record<string, unknown>;
  if (d.v !== AUDIT_EVENT_VERSION) throw new AuditEventInvalidError(`unsupported version ${String(d.v)}`);
  const seen = d.profile === undefined ? DEFAULT_AUDIT_PROFILE : d.profile;
  if (seen !== 'tenant' && seen !== 'actor') throw new AuditEventInvalidError(`unknown profile ${String(d.profile)}`);
  if (seen !== expected) throw new AuditEventInvalidError(`profile ${seen} does not match the owner profile ${expected}`);
  const prof = AUDIT_PROFILES[expected];
  const r = d.row;
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new AuditEventInvalidError('row is not an object');
  const row = r as Record<string, unknown>;
  for (const k of Object.keys(row)) if (!prof.columns.includes(k)) throw new AuditEventInvalidError(`unknown column ${k}`);
  for (const k of prof.columns) if (!(k in row)) throw new AuditEventInvalidError(`missing column ${k}`);
  for (const k of prof.requiredStrings) if (typeof row[k] !== 'string' || (row[k] as string).trim() === '') throw new AuditEventInvalidError(`${k} must be a non-empty string`);
  for (const k of prof.nullableStrings) if (row[k] !== null && typeof row[k] !== 'string') throw new AuditEventInvalidError(`${k} must be a string or null`);
  if (typeof row.createdAt !== 'string') throw new AuditEventInvalidError('createdAt must be an ISO string');
  const at = new Date(row.createdAt);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== row.createdAt) throw new AuditEventInvalidError('createdAt must be a canonical ISO timestamp');
  if (expected === 'actor') {
    return { id: row.id as string, actor: row.actor as string, action: row.action as string, resource: row.resource as string, resourceId: row.resourceId as string | null, metadata: (row.metadata ?? null) as AuditJson | null, createdAt: at };
  }
  return {
    id: row.id as string, tenantId: row.tenantId as string, actorId: row.actorId as string | null, clinicId: row.clinicId as string | null,
    action: row.action as string, resource: row.resource as string, resourceId: row.resourceId as string | null,
    patientId: row.patientId as string | null, patientMrn: row.patientMrn as string | null, metadata: (row.metadata ?? null) as AuditJson | null, createdAt: at,
  };
}

export interface AuditEnvelopeShape { sourceDb: DatabaseName; targets: DatabaseName[]; data: AuditEventData | ActorAuditEventData }
