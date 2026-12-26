import type { DatabaseName } from '../common/consumer-inputs';

/**
 * Audit outbox event contract (P12-19, PR A). The audit write of a service that does not own the audit table becomes one outbox row
 * in the caller's own transaction; the owner applies it idempotently with the SAME id and createdAt. A change to this shape is a major version.
 * Pure types and functions: no Prisma, no Nest, no database.
 */

/** Cross-database event type (must start with "xdb."): delivered by CrossDbEvents to the subscriber of the owner database. */
export const AUDIT_RECORDED_EVENT = 'xdb.audit.recorded.v1';
export const AUDIT_AGGREGATE_TYPE = 'AuditLog';
export const AUDIT_EVENT_VERSION = 1;
/** Default logical consumer name of the owner side (unique key of the inbox is consumer + event id). */
export const AUDIT_OWNER_CONSUMER = 'audit-owner';

/** Every column of the audit row, in the order of the Clinic `AuditLog` model. A column added there must be added here (parity test in the consumer). */
export const AUDIT_ROW_COLUMNS = ['id', 'tenantId', 'actorId', 'clinicId', 'action', 'resource', 'resourceId', 'patientId', 'patientMrn', 'metadata', 'createdAt'] as const;
export type AuditRowColumn = (typeof AUDIT_ROW_COLUMNS)[number];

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

/** The audit row on the wire: createdAt is an ISO string (JSON has no Date). */
export type AuditRowWire = Omit<AuditRow, 'createdAt'> & { createdAt: string };
export interface AuditEventData { v: typeof AUDIT_EVENT_VERSION; row: AuditRowWire }

export class AuditEventInvalidError extends Error {
  readonly code = 'AUDIT_EVENT_INVALID';
  constructor(message: string) { super(`audit event invalid: ${message}`); this.name = 'AuditEventInvalidError'; }
}

/** One audit id is one event: a retried business transaction cannot publish the same audit row twice. */
export const auditDedupeKey = (id: string): string => `audit:${id}`;

export function toWire(row: AuditRow): AuditRowWire {
  return { ...row, createdAt: row.createdAt.toISOString() };
}

export function toEventData(row: AuditRow): AuditEventData {
  return { v: AUDIT_EVENT_VERSION, row: toWire(row) };
}

const NULLABLE_STRINGS: AuditRowColumn[] = ['actorId', 'clinicId', 'resourceId', 'patientId', 'patientMrn'];
const REQUIRED_STRINGS: AuditRowColumn[] = ['id', 'tenantId', 'action', 'resource'];

/**
 * Validate an event payload at the owner. Rejects (throws, never returns a partial row): a missing or blank id, tenantId, action or resource,
 * an unusable createdAt, an unknown version, an unknown or missing column. A poison payload is therefore retried and surfaced by the outbox, never skipped.
 */
export function parseAuditEvent(data: unknown): AuditRow {
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw new AuditEventInvalidError('payload is not an object');
  const d = data as Record<string, unknown>;
  if (d.v !== AUDIT_EVENT_VERSION) throw new AuditEventInvalidError(`unsupported version ${String(d.v)}`);
  const r = d.row;
  if (!r || typeof r !== 'object' || Array.isArray(r)) throw new AuditEventInvalidError('row is not an object');
  const row = r as Record<string, unknown>;
  for (const k of Object.keys(row)) if (!(AUDIT_ROW_COLUMNS as readonly string[]).includes(k)) throw new AuditEventInvalidError(`unknown column ${k}`);
  for (const k of AUDIT_ROW_COLUMNS) if (!(k in row)) throw new AuditEventInvalidError(`missing column ${k}`);
  for (const k of REQUIRED_STRINGS) if (typeof row[k] !== 'string' || (row[k] as string).trim() === '') throw new AuditEventInvalidError(`${k} must be a non-empty string`);
  for (const k of NULLABLE_STRINGS) if (row[k] !== null && typeof row[k] !== 'string') throw new AuditEventInvalidError(`${k} must be a string or null`);
  if (typeof row.createdAt !== 'string') throw new AuditEventInvalidError('createdAt must be an ISO string');
  const at = new Date(row.createdAt);
  if (Number.isNaN(at.getTime()) || at.toISOString() !== row.createdAt) throw new AuditEventInvalidError('createdAt must be a canonical ISO timestamp');
  return {
    id: row.id as string, tenantId: row.tenantId as string, actorId: row.actorId as string | null, clinicId: row.clinicId as string | null,
    action: row.action as string, resource: row.resource as string, resourceId: row.resourceId as string | null,
    patientId: row.patientId as string | null, patientMrn: row.patientMrn as string | null, metadata: (row.metadata ?? null) as AuditJson | null, createdAt: at,
  };
}

export interface AuditEnvelopeShape { sourceDb: DatabaseName; targets: DatabaseName[]; data: AuditEventData }
