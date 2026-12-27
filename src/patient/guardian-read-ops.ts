import { ApiError, badRequest } from '../common/errors';

/**
 * AH-C2 P12-12a (W981): the four narrow guardian read ops G1 to G4 of the `patient-identity` port, written as pure functions over a minimal
 * `dependant` delegate so the rule exists ONCE next to `PatientService.assertGuardian` and is testable without a database.
 * Nothing identifying crosses: booleans, counts and opaque ids only (no name, date of birth, relationship or expiry date).
 */
export const DEPENDANTS_LIVE_MAX = 100;
export const GUARDIAN_DEPENDANTS_MAX = 100;
export type GuardianCode = 'OK' | 'NOT_GUARDIAN' | 'GUARDIAN_ACCESS_EXPIRED';

export interface DependantDelegate {
  findFirst(args: { where: Record<string, unknown>; select: Record<string, boolean> }): Promise<{ expiresAt: Date | null } | null>;
  count(args: { where: Record<string, unknown> }): Promise<number>;
  findMany(args: { where: Record<string, unknown>; select: Record<string, boolean>; orderBy?: unknown; take?: number }): Promise<Array<Record<string, unknown>>>;
}
const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined);
/** The one expiry rule: access ends AT the instant of expiry (`expiresAt <= now`), exactly as `assertGuardian` and `canActFor`. */
const isExpired = (expiresAt: Date | null | undefined, now: Date): boolean => !!expiresAt && expiresAt.getTime() <= now.getTime();

/**
 * G1. `linked` = a row with this id and this guardian exists and is not deleted, REGARDLESS of expiry (the inline filter of D2, D9, D12, D16);
 * `expired` = linked and `expiresAt <= now` (owner clock). `guardianCheck` stays `linked && !expired`. Anything missing or malformed is the same
 * answer as an unknown row (no read), so nothing tells a deleted row from another guardian's row from an unknown id.
 */
export async function guardianFacts(db: Pick<DependantDelegate, 'findFirst'>, input: { sub?: unknown; dependantId?: unknown } | undefined, now: Date): Promise<{ linked: boolean; expired: boolean; code: GuardianCode }> {
  const sub = str(input?.sub), dependantId = str(input?.dependantId);
  const none = { linked: false, expired: false, code: 'NOT_GUARDIAN' as const };
  if (!sub || !dependantId) return none;
  const d = await db.findFirst({ where: { id: dependantId, guardianSub: sub, deletedAt: null }, select: { expiresAt: true } });
  if (!d) return none;
  const expired = isExpired(d.expiresAt, now);
  return { linked: true, expired, code: expired ? 'GUARDIAN_ACCESS_EXPIRED' : 'OK' };
}

/** G2. `count` = every Dependant row of the guardian (D4 does not filter deletedAt today); `countSince` = rows created strictly after `since` (D3 uses `gt`), present only when `since` is sent. */
export async function guardianSummary(db: Pick<DependantDelegate, 'count'>, input: { sub?: unknown; since?: unknown } | undefined): Promise<{ count: number; countSince?: number }> {
  const sub = str(input?.sub);
  let since: Date | undefined;
  if (input?.since !== undefined) {
    if (typeof input.since !== 'string' || !input.since.trim() || Number.isNaN(Date.parse(input.since))) throw badRequest('INVALID_INPUT', 'since must be an ISO date-time');
    since = new Date(input.since);
  }
  if (!sub) return { count: 0 };
  const count = await db.count({ where: { guardianSub: sub } });
  if (!since) return { count };
  return { count, countSince: await db.count({ where: { guardianSub: sub, createdAt: { gt: since } } }) };
}

/** G3. One answer per position for up to 100 opaque ids: live = exists, not deleted, not expired (the rule of `endLeftMembers`). One read. A bad shape or too many ids is a 400, never a partial answer. */
export async function dependantsLive(db: Pick<DependantDelegate, 'findMany'>, input: { ids?: unknown } | undefined, now: Date): Promise<{ items: Array<{ id: string; live: boolean }> }> {
  const ids = input?.ids;
  if (!Array.isArray(ids) || ids.length === 0 || ids.length > DEPENDANTS_LIVE_MAX) throw badRequest('INVALID_INPUT', `ids must hold 1 to ${DEPENDANTS_LIVE_MAX} ids`);
  const clean = ids.map((v) => (typeof v === 'string' && v.trim() ? v : undefined));
  if (clean.some((v) => v === undefined)) throw badRequest('INVALID_INPUT', 'every id must be a non-blank string');
  const unique = [...new Set(clean as string[])];
  const rows = await db.findMany({ where: { id: { in: unique } }, select: { id: true, expiresAt: true, deletedAt: true } });
  const live = new Map<string, boolean>();
  for (const r of rows) live.set(String(r.id), !r.deletedAt && !isExpired(r.expiresAt as Date | null, now));
  return { items: (clean as string[]).map((id) => ({ id, live: live.get(id) === true })) };
}

/**
 * G4. The guardian's links that are not deleted (the D13 filter) as opaque ids with an `expired` flag, oldest first. More than the cap is a
 * refusal (413), never a silently shortened list of authorised ids.
 */
export async function guardianDependantIds(db: Pick<DependantDelegate, 'findMany'>, input: { sub?: unknown } | undefined, now: Date): Promise<{ items: Array<{ id: string; expired: boolean }> }> {
  const sub = str(input?.sub);
  if (!sub) return { items: [] };
  const rows = await db.findMany({ where: { guardianSub: sub, deletedAt: null }, select: { id: true, expiresAt: true }, orderBy: [{ createdAt: 'asc' }, { id: 'asc' }], take: GUARDIAN_DEPENDANTS_MAX + 1 });
  if (rows.length > GUARDIAN_DEPENDANTS_MAX) throw new ApiError(413, 'GUARDIAN_DEPENDANTS_CAP_EXCEEDED', `more than ${GUARDIAN_DEPENDANTS_MAX} dependants`);
  return { items: rows.map((r) => ({ id: String(r.id), expired: isExpired(r.expiresAt as Date | null, now) })) };
}
