import { AUDIT_GENESIS, auditHash, type AuditEntry } from './country-policy-audit';
import type { SqlTx } from './country-policy-db';
import type { ActivationWindow, ParameterKind, PolicyEvent, PolicySet, PolicyState, PolicyVersion, ValidationRecord, VersionBundle, Approval } from './country-policy-core.port';

/** ISO-8601 UTC with milliseconds, identical on every driver. */
export const TS = (c: string): string => `to_char(${c} AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
const nz = <T>(v: T | null | undefined): T | undefined => (v === null || v === undefined ? undefined : v);
const arr = (v: unknown): string[] => (Array.isArray(v) ? (v as string[]) : typeof v === 'string' ? v.replace(/^\{|\}$/g, '').split(',').filter(Boolean) : []);

interface SetDb { id: string; domain: string; countryCode: string; legalEntityId: string | null; productCode: string | null; providerClass: string | null }
interface VerDb { id: string; setId: string; versionNo: number; supersedesId: string | null; effectiveFrom: string; effectiveTo: string | null; reviewDueAt: string; contentHash: string; makerId: string; createdAt: string; currentState: PolicyState }
interface ParDb { versionId: string; key: string; kind: ParameterKind; valueJson: unknown | null }
interface ValDb { id: string; versionId: string; keys: unknown; validatorKind: ValidationRecord['validatorKind']; validatorRef: string; country: string; outcome: ValidationRecord['outcome']; validFrom: string; validUntil: string | null; documentRefs: unknown; recordedBy: string; recordedAt: string; revokedBy: string | null; revokedAt: string | null }
interface EvDb { versionId: string; seq: number; event: PolicyEvent['event']; fromState: PolicyState; toState: PolicyState; at: string; actorId: string; role: PolicyEvent['role']; reasonCode: string | null; parameterKey: string | null; closesAt: string | null; prevHash: string; hash: string }
interface ApDb { versionId: string; approverId: string; mfaFresh: boolean; ticketNo: string; at: string }

export const SET_SQL = `SELECT "id","domain","countryCode","legalEntityId","productCode","providerClass" FROM "CountryPolicySet"`;
const VER_SQL = `SELECT "id","setId","versionNo","supersedesId",${TS('"effectiveFrom"')} AS "effectiveFrom",${TS('"effectiveTo"')} AS "effectiveTo",${TS('"reviewDueAt"')} AS "reviewDueAt","contentHash","makerId",${TS('"createdAt"')} AS "createdAt","currentState" FROM "CountryPolicyVersion"`;
const VAL_SQL = `SELECT "id","versionId","keys","validatorKind","validatorRef","country","outcome",${TS('"validFrom"')} AS "validFrom",${TS('"validUntil"')} AS "validUntil","documentRefs","recordedBy",${TS('"recordedAt"')} AS "recordedAt","revokedBy",${TS('"revokedAt"')} AS "revokedAt" FROM "CountryPolicyValidation"`;
const EV_SQL = `SELECT "versionId","seq","event","fromState","toState",${TS('"at"')} AS "at","actorId","role","reasonCode","parameterKey",${TS('"closesAt"')} AS "closesAt","prevHash","hash" FROM "CountryPolicyEvent"`;
const AP_SQL = `SELECT "versionId","approverId","mfaFresh","ticketNo",${TS('"at"')} AS "at" FROM "CountryPolicyApproval"`;

export interface LoadQuery { domain?: string; country?: string; setIds?: readonly string[]; /** Only data recorded at or before this instant (history). */ upTo?: string }

/** Read sets with their versions, events, records and approvals as the core's `PolicySet[]`. Country is the isolation boundary: never read another country when `country` is given. */
export async function loadSets(tx: SqlTx, q: LoadQuery): Promise<PolicySet[]> {
  const sets = await tx.query<SetDb>(`${SET_SQL} WHERE ($1::text IS NULL OR "domain" = $1) AND ($2::text IS NULL OR "countryCode" = $2) AND ($3::text[] IS NULL OR "id" = ANY($3::text[])) ORDER BY "id"`, [q.domain ?? null, q.country ?? null, q.setIds ? [...q.setIds] : null]);
  if (sets.length === 0) return [];
  const ids = sets.map((s) => s.id);
  const up = q.upTo ?? null;
  const vers = await tx.query<VerDb>(`${VER_SQL} WHERE "setId" = ANY($1::text[]) AND ($2::timestamptz IS NULL OR "createdAt" <= $2::timestamptz) ORDER BY "setId","versionNo"`, [ids, up]);
  const vids = vers.map((v) => v.id);
  const [pars, vals, evs, aps] = vids.length === 0 ? [[], [], [], []] as [ParDb[], ValDb[], EvDb[], ApDb[]] : await Promise.all([
    tx.query<ParDb>(`SELECT "versionId","key","kind","valueJson" FROM "CountryPolicyParameter" WHERE "versionId" = ANY($1::text[]) ORDER BY "versionId","key"`, [vids]),
    tx.query<ValDb>(`${VAL_SQL} WHERE "versionId" = ANY($1::text[]) AND ($2::timestamptz IS NULL OR "recordedAt" <= $2::timestamptz)`, [vids, up]),
    tx.query<EvDb>(`${EV_SQL} WHERE "versionId" = ANY($1::text[]) AND ($2::timestamptz IS NULL OR "at" <= $2::timestamptz) ORDER BY "versionId","seq"`, [vids, up]),
    tx.query<ApDb>(`${AP_SQL} WHERE "versionId" = ANY($1::text[]) AND ($2::timestamptz IS NULL OR "at" <= $2::timestamptz)`, [vids, up]),
  ]);
  return sets.map((s) => ({
    setId: s.id, domain: s.domain, country: s.countryCode, ...(s.legalEntityId ? { legalEntityId: s.legalEntityId } : {}), ...(s.productCode ? { productCode: s.productCode } : {}), ...(s.providerClass ? { providerClass: s.providerClass } : {}),
    versions: vers.filter((v) => v.setId === s.id).map((v) => bundle(s, v, pars, vals, evs, aps, up)),
  }));
}

function bundle(s: SetDb, v: VerDb, pars: ParDb[], vals: ValDb[], evs: EvDb[], aps: ApDb[], upTo: string | null): VersionBundle {
  const version: PolicyVersion = {
    id: v.id, setId: v.setId, versionNo: v.versionNo, country: s.countryCode, effectiveFrom: v.effectiveFrom, ...(v.effectiveTo ? { effectiveTo: v.effectiveTo } : {}), reviewDueAt: v.reviewDueAt,
    params: pars.filter((p) => p.versionId === v.id).map((p) => ({ key: p.key, value: p.valueJson ?? null })), makerId: v.makerId,
  };
  const records: ValidationRecord[] = vals.filter((r) => r.versionId === v.id).map((r) => ({
    id: r.id, versionId: r.versionId, validatorKind: r.validatorKind, validatorRef: r.validatorRef, country: r.country, keys: arr(r.keys), outcome: r.outcome, validFrom: r.validFrom,
    ...(nz(r.validUntil) ? { validUntil: r.validUntil! } : {}), documentRefs: arr(r.documentRefs), recordedBy: r.recordedBy, recordedAt: r.recordedAt,
    // a revocation after the history cut-off had not happened yet
    ...(r.revokedAt && (upTo === null || Date.parse(r.revokedAt) <= Date.parse(upTo)) ? { revokedAt: r.revokedAt, ...(r.revokedBy ? { revokedBy: r.revokedBy } : {}) } : {}),
  }));
  const events: PolicyEvent[] = evs.filter((e) => e.versionId === v.id).map((e) => ({
    seq: e.seq, event: e.event, from: e.fromState, to: e.toState, at: e.at, actorId: e.actorId, role: e.role, ...(nz(e.reasonCode) ? { reasonCode: e.reasonCode! } : {}), ...(nz(e.parameterKey) ? { parameterKey: e.parameterKey! } : {}), ...(nz(e.closesAt) ? { closesAt: e.closesAt! } : {}), prevHash: e.prevHash, hash: e.hash,
  }));
  const approvals: Approval[] = aps.filter((a) => a.versionId === v.id).map((a) => ({ versionId: a.versionId, approverId: a.approverId, mfaFresh: a.mfaFresh, ticketNo: a.ticketNo, at: a.at }));
  return { version, events, records, approvals };
}

export async function loadActivations(tx: SqlTx, q: { domain?: string; country?: string; upTo?: string }): Promise<ActivationWindow[]> {
  const rows = await tx.query<{ operation: string; country: string; legalEntityId: string | null; productCode: string | null; effectiveFrom: string; effectiveTo: string | null }>(
    `SELECT "operation","country","legalEntityId","productCode",${TS('"effectiveFrom"')} AS "effectiveFrom",${TS('"effectiveTo"')} AS "effectiveTo" FROM "CountryPolicyActivation" WHERE ($1::text IS NULL OR "domain" = $1) AND ($2::text IS NULL OR "country" = $2) AND ($3::timestamptz IS NULL OR "createdAt" <= $3::timestamptz) ORDER BY "createdAt","id"`, [q.domain ?? null, q.country ?? null, q.upTo ?? null]);
  const cut = q.upTo === undefined ? undefined : Date.parse(q.upTo);
  return rows.map((r) => ({
    operation: r.operation, country: r.country, ...(r.legalEntityId ? { legalEntityId: r.legalEntityId } : {}), ...(r.productCode ? { productCode: r.productCode } : {}), from: r.effectiveFrom,
    // a closure after the history cut-off had not happened yet
    ...(r.effectiveTo && (cut === undefined || Date.parse(r.effectiveTo) <= cut) ? { to: r.effectiveTo } : {}),
  }));
}

// ---------- append-only audit with advisory-lock-serialised chains ----------
export async function lockKey(tx: SqlTx, key: string): Promise<void> { await tx.query(`SELECT 1 AS "ok" FROM (SELECT pg_advisory_xact_lock(hashtextextended($1, 0))) AS "l"`, [key]); }

export interface AuditInput { subjectType: string; subjectId: string; event: string; actorId: string; actorRole: string; reasonCode: string; reasonText?: string; at: string; detail?: unknown }
/** Append one audit row. The caller MUST hold `lockKey(tx, chainKey)`; the chain is then gap-free and tamper-evident. */
export async function appendAudit(tx: SqlTx, chainKey: string, e: AuditInput): Promise<void> {
  const last = (await tx.query<{ seq: number; hash: string }>(`SELECT "seq","hash" FROM "CountryPolicyAudit" WHERE "chainKey" = $1 ORDER BY "seq" DESC LIMIT 1`, [chainKey]))[0];
  const entry: AuditEntry = { chainKey, seq: (last?.seq ?? 0) + 1, subjectType: e.subjectType, subjectId: e.subjectId, event: e.event, actorId: e.actorId, actorRole: e.actorRole, reasonCode: e.reasonCode, reasonText: (e.reasonText ?? '').slice(0, 500), at: e.at, detail: e.detail ?? {} };
  const prev = last?.hash ?? AUDIT_GENESIS;
  await tx.query(
    `INSERT INTO "CountryPolicyAudit" ("chainKey","seq","subjectType","subjectId","event","actorId","actorRole","reasonCode","reasonText","at","detail","prevHash","hash") VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::timestamptz,$11::jsonb,$12,$13)`,
    [chainKey, entry.seq, entry.subjectType, entry.subjectId, entry.event, entry.actorId, entry.actorRole, entry.reasonCode, entry.reasonText, entry.at, JSON.stringify(entry.detail), prev, auditHash(prev, entry)]);
}
export async function readAudit(tx: SqlTx, chainKey: string): Promise<(AuditEntry & { prevHash: string; hash: string })[]> {
  return tx.query(`SELECT "chainKey","seq","subjectType","subjectId","event","actorId","actorRole","reasonCode","reasonText",${TS('"at"')} AS "at","detail","prevHash","hash" FROM "CountryPolicyAudit" WHERE "chainKey" = $1 ORDER BY "seq"`, [chainKey]);
}
export async function lastAuditAt(tx: SqlTx, chainKey: string): Promise<string | undefined> {
  return (await tx.query<{ at: string }>(`SELECT ${TS('MAX("at")')} AS "at" FROM "CountryPolicyAudit" WHERE "chainKey" = $1`, [chainKey]))[0]?.at ?? undefined;
}

export async function insertEvents(tx: SqlTx, versionId: string, events: readonly PolicyEvent[]): Promise<void> {
  for (const e of events) {
    await tx.query(
      `INSERT INTO "CountryPolicyEvent" ("versionId","seq","event","fromState","toState","at","actorId","role","reasonCode","parameterKey","closesAt","prevHash","hash") VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,$8,$9,$10,$11::timestamptz,$12,$13)`,
      [versionId, e.seq, e.event, e.from, e.to, e.at, e.actorId, e.role, e.reasonCode ?? null, e.parameterKey ?? null, e.closesAt ?? null, e.prevHash, e.hash]);
  }
  const last = events[events.length - 1];
  if (last) await tx.query(`UPDATE "CountryPolicyVersion" SET "currentState" = $2 WHERE "id" = $1`, [versionId, last.to]);
}
