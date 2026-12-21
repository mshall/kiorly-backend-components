/**
 * Contextual authorization. Pure: the caller passes relationships read from the database now (never token claims).
 * A permission held in one organisation, facility or branch says nothing about any other.
 */
import { isLive, typeRule, type Permission, type Timed } from './relationship-rules';

export interface GrantFact extends Timed {
  id: string;
  type: string;
  sourceKind: string;
  sourceId: string;
  targetKind: string;
  targetId: string;
  branchId: string | null;
  allBranches: boolean;
  permissions: string[];
  /** `purposes` limits what the grant may be used for. */
  restrictions?: unknown;
}
export interface AccessContext { organizationId?: string; facilityId?: string; branchId?: string }
export interface Decision { allowed: boolean; reasons: string[]; relationshipIds: string[] }

export interface DecisionInput {
  /** The account itself and any practitioner record linked to it. */
  subjects: { kind: string; id: string }[];
  permission: Permission;
  context: AccessContext;
  /** Relationships whose source is one of the subjects. */
  grants: GrantFact[];
  /** OPERATES links of the context organisation, so an organisation-wide grant can reach a facility it operates today. */
  operates: GrantFact[];
  /** Why the caller is asking. A grant limited to some purposes needs it. */
  purpose?: string;
}

export function decide(i: DecisionInput, at: Date): Decision {
  const { organizationId, facilityId, branchId } = i.context;
  if (!organizationId && !facilityId) return { allowed: false, reasons: ['CONTEXT_REQUIRED'], relationshipIds: [] };
  const mine = i.grants.filter((g) => i.subjects.some((s) => s.kind === g.sourceKind && s.id === g.sourceId));

  const operated = (kind: 'FACILITY' | 'BRANCH', id: string) =>
    i.operates.find((o) => o.type === 'OPERATES' && o.sourceId === organizationId && o.targetKind === kind && o.targetId === id && isLive(o, at));
  if (organizationId && facilityId && !operated('FACILITY', facilityId)) return { allowed: false, reasons: ['FACILITY_NOT_OPERATED_BY_ORGANIZATION'], relationshipIds: [] };

  const inContext = mine.filter((g) => {
    if (g.targetKind === 'ORGANIZATION') {
      if (g.targetId !== organizationId) return false;
      if (g.branchId) return g.branchId === branchId;
      // Without a branch on the grant, reaching a branch or facility needs an explicit organisation-wide grant.
      return branchId || facilityId ? g.allBranches : true;
    }
    if (g.targetKind === 'FACILITY') return !!facilityId && g.targetId === facilityId && (g.branchId ? g.branchId === branchId : !branchId || g.allBranches);
    if (g.targetKind === 'BRANCH') return !!branchId && g.targetId === branchId && (!organizationId || !!operated('BRANCH', branchId));
    return false;
  });
  if (!inContext.length) return { allowed: false, reasons: ['NO_RELATIONSHIP_IN_CONTEXT'], relationshipIds: [] };

  const live = inContext.filter((g) => isLive(g, at));
  if (!live.length) return { allowed: false, reasons: ['RELATIONSHIP_NOT_ACTIVE'], relationshipIds: [] };

  const granting = live.filter((g) => g.permissions.includes(i.permission) && typeRule(g.type)?.permissions.includes(i.permission));
  if (!granting.length) return { allowed: false, reasons: ['PERMISSION_NOT_GRANTED'], relationshipIds: [] };
  const fit = granting.filter((g) => {
    const only = (g.restrictions as { purposes?: string[] } | null | undefined)?.purposes;
    return !only?.length || (!!i.purpose && only.includes(i.purpose));
  });
  if (!fit.length) return { allowed: false, reasons: [i.purpose ? 'PURPOSE_NOT_ALLOWED' : 'PURPOSE_REQUIRED'], relationshipIds: [] };
  return { allowed: true, reasons: [], relationshipIds: fit.map((g) => g.id) };
}
