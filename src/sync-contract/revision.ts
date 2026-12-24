import { CONFLICT_SCHEMA } from './types';
import type { ConflictEnvelope, Resolution, ResourceRef, ResourceSnapshot, ServerConflictCode } from './types';

const FIELD_RE = /^[A-Za-z0-9_.\[\]-]{1,128}$/;
const RESOLUTIONS: readonly Resolution[] = ['keepMine', 'retry', 'discard'];

export interface ConflictHints {
  /** Names of the fields that differ. Names only: anything that is not a plain field name (a value, a sentence) is dropped. */
  readonly fields?: readonly string[];
  readonly allowedResolutions?: readonly Resolution[];
}

export function safeFields(fields: readonly unknown[] | undefined): string[] | undefined {
  if (!fields) return undefined;
  return fields.filter((f): f is string => typeof f === 'string' && FIELD_RE.test(f)).slice(0, 100);
}

/** Builds the typed envelope the client parks on (`kiorly.sync.conflict/1`). Never overwrites anything: it only describes the server state. */
export function buildConflictEnvelope(i: {
  code: ServerConflictCode; resource?: ResourceRef; baseRevision: string | null; serverRevision: string | null; serverState?: unknown;
  clinical?: boolean; hints?: ConflictHints;
}): ConflictEnvelope {
  const fields = safeFields(i.hints?.fields);
  let allowed: readonly Resolution[] | undefined = i.hints?.allowedResolutions?.filter((r) => RESOLUTIONS.includes(r));
  // A finalised, deleted or invalid-transition record can only be discarded; a clinical edit never offers `keepMine` unless the caller lists it explicitly.
  if (i.code !== 'REVISION_MISMATCH') allowed = ['discard'];
  else if (!allowed) allowed = i.clinical ? ['retry', 'discard'] : ['keepMine', 'retry', 'discard'];
  return {
    schema: CONFLICT_SCHEMA, code: i.code, ...(i.resource ? { resource: { type: i.resource.type, id: i.resource.id } } : {}),
    baseRevision: i.baseRevision, serverRevision: i.serverRevision,
    ...(i.serverState !== undefined ? { serverState: i.serverState } : {}), ...(fields && fields.length ? { fields } : {}), allowedResolutions: allowed,
  };
}

export type RevisionPolicy = 'required-for-existing' | 'optional-non-clinical';
export type RevisionCheck =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: 'conflict'; readonly envelope: ConflictEnvelope }
  | { readonly ok: false; readonly reason: 'precondition_required' };

/**
 * Compare-and-set precondition, as a pure decision (the caller already holds the write lock and reads `current` under it).
 * - no record, no base: a create, allowed. No record, a base: RESOURCE_GONE.
 * - a finalised record: ALREADY_FINAL, whatever the base says.
 * - record exists, no base: 428 (a base revision is required). Only a NON-clinical caller may opt out with `optional-non-clinical`; a clinical or financial edit never falls back to last-write-wins.
 * - base differs from the stored revision (strict string equality): REVISION_MISMATCH with the server revision.
 * The write must still be conditional on the same revision (defence in depth); this function never writes.
 */
export function checkBaseRevision(i: {
  resource: ResourceRef; baseRevision: string | null; current: ResourceSnapshot | null; policy?: RevisionPolicy; clinical?: boolean; hints?: ConflictHints;
}): RevisionCheck {
  const { resource, baseRevision, current } = i;
  const env = (code: ServerConflictCode) => ({ ok: false as const, reason: 'conflict' as const, envelope: buildConflictEnvelope({
    code, resource, baseRevision, serverRevision: current ? current.revision : null, serverState: current?.state, clinical: i.clinical, hints: i.hints }) });
  if (!current) return baseRevision === null ? { ok: true } : env('RESOURCE_GONE');
  if (current.final) return env('ALREADY_FINAL');
  if (baseRevision === null) return (i.policy === 'optional-non-clinical' && !i.clinical) ? { ok: true } : { ok: false, reason: 'precondition_required' };
  return baseRevision === current.revision ? { ok: true } : env('REVISION_MISMATCH');
}
