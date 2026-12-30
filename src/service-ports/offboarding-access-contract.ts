import { PortError } from './port-contract';

/**
 * Closed contract of the read-only `patient-identity.offboardingReconciliation` op (Q-718 F3): the same departure scope as the existing
 * `offboardingRevokeRelationships` input minus `transitionId` (a read does not record a transition), bounded lists, fixed messages that
 * echo nothing. The mutating `offboardingRevokeAccess` op reuses the unchanged `validateOffboardingRevokeInput` contract.
 */
export interface OffboardingReconcileInput {
  subjectPairs: Array<{ sourceKind: 'PRACTITIONER' | 'ACCOUNT'; sourceId: string }>;
  targetIds: string[];
  nowIso: string;
}

const SAFE_ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const STRICT_ISO = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,3})?Z$/;
const bad = (rule: string) => new PortError(400, 'INVALID_INPUT', rule);
const plain = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);

/** Closed contract of `patient-identity.offboardingReconciliation`: no caller `where`/`data`, no echo of any value. */
export function validateOffboardingReconcileInput(raw: unknown): OffboardingReconcileInput {
  try {
    return validateReconcileStrict(raw);
  } catch (e) {
    if (e instanceof PortError) throw e;
    throw bad('input is not readable');
  }
}

/** Validation body; a throwing getter/Proxy is mapped to the same 400 INVALID_INPUT by the public validator (never a raw error). */
function validateReconcileStrict(raw: unknown): OffboardingReconcileInput {
  if (!plain(raw)) throw bad('input must be a plain object');
  const keys = Object.keys(raw).sort();
  if (keys.join(',') !== ['nowIso', 'subjectPairs', 'targetIds'].sort().join(',')) throw bad('input keys are not the closed set');
  const pairsRaw = raw.subjectPairs;
  if (!Array.isArray(pairsRaw) || pairsRaw.length < 1 || pairsRaw.length > 4) throw bad('subjectPairs must hold 1 to 4 items');
  const subjectPairs = pairsRaw.map((p) => {
    if (!plain(p) || Object.keys(p).sort().join(',') !== 'sourceId,sourceKind') throw bad('each subject pair holds only sourceKind and sourceId');
    const sourceKind = p.sourceKind, sourceId = p.sourceId;
    if (sourceKind !== 'PRACTITIONER' && sourceKind !== 'ACCOUNT') throw bad('sourceKind is not allowed');
    if (typeof sourceId !== 'string' || !SAFE_ID.test(sourceId)) throw bad('sourceId is invalid');
    return { sourceKind, sourceId } as { sourceKind: 'PRACTITIONER' | 'ACCOUNT'; sourceId: string };
  });
  const tRaw = raw.targetIds;
  if (!Array.isArray(tRaw) || tRaw.length < 1 || tRaw.length > 200) throw bad('targetIds must hold 1 to 200 items');
  const targetIds = tRaw.map((t) => { if (typeof t !== 'string' || !SAFE_ID.test(t)) throw bad('targetIds holds an invalid id'); return t; });
  const nowIso = raw.nowIso;
  if (typeof nowIso !== 'string' || nowIso.length > 32) throw bad('nowIso must be an ISO instant in UTC');
  const m = STRICT_ISO.exec(nowIso);
  if (!m) throw bad('nowIso must be an ISO instant in UTC');
  const y = Number(m[1]), mo = Number(m[2]), d = Number(m[3]), h = Number(m[4]), mi = Number(m[5]), se = Number(m[6]);
  if (mo < 1 || mo > 12 || d < 1 || d > new Date(Date.UTC(y, mo, 0)).getUTCDate() || h > 23 || mi > 59 || se > 59 || Number.isNaN(new Date(nowIso).getTime())) throw bad('nowIso is not a valid calendar instant');
  return { subjectPairs, targetIds: [...new Set(targetIds)], nowIso };
}
