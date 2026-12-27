import {
  assessAssuranceNow,
  meetsOperationAssurance,
  type AssuranceAssessment,
  type AssuranceEvidenceKind,
  type AssuranceEvidenceRecord,
} from '@kiorly/patient-identity';
import { Prisma } from '@kiorly/prisma-client';
import { badRequest } from '../common/errors';

/**
 * AH-C2 P12-28-E W3 S1 (V22.5 CP-14, ANSWER c31f05b23): the surgical-care readiness read on the `patient-identity` port, derived ON THE OWNER as one boolean.
 *
 * The rule is the one `EmpiService.identityDowngraded(db, subjectSub)` already applied for the Marketplace surgical-care gate (src/empi/empi.service.ts:107-114): a person
 * with no master identity, or who was never verified, is not "downgraded"; a SUSPENDED master is; a person who has verification evidence that no longer carries IA3 for
 * `surgical_coordination` (revoked, expired, only weak evidence, or evidence whose verifier source is not ACTIVE) is. `EmpiService` delegates here, so there is ONE rule.
 *
 * The port op (`identityDowngraded`) takes only `{ sub }`: no transaction, no db handle, no kupid, no evidence, no source fields. It answers only `{ downgraded: boolean }`:
 * no `EmpiVerifierSource` row, no evidence row, no `allowedKinds`/`allowedMethods`, no approval text, no identifier ever crosses (E-A2/E-A5 of AH_C2_P12_28_E_ACCEPTANCE).
 * Input rules are fail closed: anything other than a plain object whose only key is `sub`, a non-blank string of at most 200 characters, is a 400 INVALID_INPUT without a
 * read — never a silent `false`. The subject is looked up EXACTLY as sent (no trim, no coercion), the key rule of the other patient-identity read ops.
 */
export const IDENTITY_DOWNGRADED_MAX_SUB = 200;
/** The identity operation the readiness boolean is derived for; `meetsOperationAssurance` requires IA3 for it. */
export const IDENTITY_DOWNGRADED_OPERATION = 'surgical_coordination' as const;

/** The slice of Prisma the owner read uses: three SELECTs on the unmanaged EMPI tables (no Prisma delegate exists for them). A transaction client satisfies it too. */
export interface EmpiReadDb { $queryRaw<T = unknown>(q: Prisma.Sql): Promise<T>; }

/** The whole answer of the port op: one derived boolean, nothing else. */
export interface IdentityDowngradedAnswer { downgraded: boolean }

/** One `EmpiEvidence` row as selected by assessWithRead (raw table column names). */
export interface EvidenceRow {
  evidenceId: string; kupid: string; kind: AssuranceEvidenceKind; sourceRef: string; method: string; verifierSub: string;
  holderBound: boolean; verifiedAt: string; validUntil: string | null; revokedAt: string | null;
}

const nowIso = () => new Date().toISOString();

/** The subject key rule of the op: non-blank string, at most 200 characters, EXACTLY as sent. */
const keyOf = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' && v.length <= IDENTITY_DOWNGRADED_MAX_SUB ? v : undefined);

/**
 * The assurance assessment over the evidence rows whose verifier source is ACTIVE (the join the old `EmpiService.assessWith` ran), computed against the owner clock.
 * Shared by `EmpiService.assessWith` and the readiness read so both derive from the same rows and the same library rule.
 */
export async function assessWithRead(db: EmpiReadDb, kupid: string, clock: () => string = nowIso): Promise<AssuranceAssessment> {
  const rows = await db.$queryRaw<EvidenceRow[]>(Prisma.sql`SELECT e.* FROM "EmpiEvidence" e JOIN "EmpiVerifierSource" s ON s."sourceRef" = e."sourceRef" AND s."status" = 'ACTIVE' WHERE e."kupid" = ${kupid}`);
  const records: AssuranceEvidenceRecord[] = rows.map((r) => ({
    kind: r.kind, verifiedAt: r.verifiedAt, validUntil: r.validUntil ?? undefined, revoked: r.revokedAt !== null,
    source: r.sourceRef, holderBound: r.holderBound, subjectRef: r.kupid,
  }));
  return assessAssuranceNow({ evidence: [], evidenceRecords: records, expectedSubjectRef: kupid }, () => new Date(clock()));
}

/**
 * The downgraded rule for one subject reference (the body of the old `EmpiService.identityDowngraded`): no master -> false; SUSPENDED -> true; never verified -> false;
 * otherwise the evidence must currently reach the surgical-coordination assurance bar. The three reads are the same statements the owner ran before (one boolean out).
 */
export async function identityDowngradedForSubject(db: EmpiReadDb, subjectSub: string, clock: () => string = nowIso): Promise<boolean> {
  const [who] = await db.$queryRaw<{ kupid: string; status: string }[]>(Prisma.sql`SELECT m."kupid", m."status" FROM "EmpiSubject" s JOIN "EmpiMaster" m ON m."kupid" = s."kupid" WHERE s."subjectSub" = ${subjectSub} AND s."dependantId" IS NULL`);
  if (!who) return false;
  if (who.status === 'SUSPENDED') return true;
  const [had] = await db.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM "EmpiEvidence" WHERE "kupid" = ${who.kupid}`);
  if (!had?.n) return false;
  return !meetsOperationAssurance((await assessWithRead(db, who.kupid, clock)).level, IDENTITY_DOWNGRADED_OPERATION);
}

/**
 * The `patient-identity` port op `identityDowngraded`: input ONLY `{ sub }` (exactly one own key; no tx, no db handle, no other field), answer ONLY `{ downgraded: boolean }`.
 * A malformed shape or subject is a 400 INVALID_INPUT without any read — never "not downgraded". An unexpected read failure propagates (never `false`).
 */
export async function identityDowngradedRead(db: EmpiReadDb, input: unknown, clock: () => string = nowIso): Promise<IdentityDowngradedAnswer> {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw badRequest('INVALID_INPUT', 'sub is required');
  const keys = Object.keys(input as Record<string, unknown>);
  if (keys.some((k) => k !== 'sub')) throw badRequest('INVALID_INPUT', 'only sub is accepted');
  const sub = keyOf((input as { sub?: unknown }).sub);
  if (!sub) throw badRequest('INVALID_INPUT', `sub must be a non-blank string of at most ${IDENTITY_DOWNGRADED_MAX_SUB} characters`);
  return { downgraded: await identityDowngradedForSubject(db, sub, clock) };
}
