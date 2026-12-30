import { Injectable } from '@nestjs/common';
import { Prisma } from '@kiorly/prisma-client';
import type { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { IdentitySupport, isOps, type Ref } from './identity-support.service';
import { canMove, effectiveStatus, familyScopeWriteError, PURPOSES, typeRule, type Status } from './relationship-rules';

export interface RelationshipRequest {
  type: string;
  source: Ref;
  target: Ref;
  branchId?: string;
  allBranches?: boolean;
  market?: string;
  permissions?: string[];
  restrictions?: Record<string, unknown>;
  agreementRef?: string;
  evidenceRef?: string;
  validFrom?: string;
  validTo?: string;
}

/** Permissions that let the holder hand out access: only someone who already manages the organisation as owner or representative may grant them. */
const DELEGATING = ['MANAGE_RELATIONSHIPS', 'VIEW_FINANCE'];

type Row = Prisma.IdentityRelationshipGetPayload<object>;
const src = (r: Row): Ref => ({ kind: r.sourceKind, id: r.sourceId });
const tgt = (r: Row): Ref => ({ kind: r.targetKind, id: r.targetId });
const view = (r: Row) => ({ ...r, effectiveStatus: effectiveStatus(r, new Date()) });

@Injectable()
export class RelationshipsService {
  constructor(private readonly prisma: PrismaService, private readonly support: IdentitySupport, private readonly zoneReads: ZoneReads) {}

  /**
   * A closed or merged record takes no new relationships. A reference the master registry does not hold (an agency, say) is
   * accepted only from operations or from someone already verified to act for it, so nobody can claim an invented organisation.
   */
  private async assertUsable(u: AuthUser, ref: Ref) {
    const where = { where: { id: ref.id }, select: { status: true } } as const;
    const found: { status?: string; id?: string } | null =
      ref.kind === 'PRACTITIONER' ? await this.zoneReads.of('RegistryPractitioner').findUnique({ where: { id: ref.id }, select: { id: true } })
        : ref.kind === 'FACILITY' ? await this.zoneReads.of('RegistryFacility').findUnique({ where: { id: ref.id }, select: { id: true } })
          : ref.kind === 'ORGANIZATION' ? await this.zoneReads.of('MasterOrganization').findUnique(where)
            : ref.kind === 'BRANCH' ? await this.zoneReads.of('RegistryBranch').findUnique(where)
              : {}; // ACCOUNT and PRODUCT are references owned elsewhere
    const closed = found?.status === 'CLOSED' || found?.status === 'MERGED';
    if (found && !closed) return;
    if (!found && (isOps(u) || await this.support.controls(this.prisma, u.sub, ref))) return;
    throw notFound('IDENTITY_ENTITY_NOT_FOUND', `Unknown ${ref.kind.toLowerCase()} reference`);
  }

  async request(u: AuthUser, input: RelationshipRequest) {
    const rule = typeRule(input.type);
    if (!rule) throw badRequest('RELATIONSHIP_TYPE_UNKNOWN', 'Unknown relationship type');
    if (!(rule.source as readonly string[]).includes(input.source.kind) || !(rule.target as readonly string[]).includes(input.target.kind)) throw badRequest('RELATIONSHIP_ENDPOINTS_INVALID', 'This relationship type does not connect these kinds');
    if (input.source.kind === input.target.kind && input.source.id === input.target.id) throw badRequest('RELATIONSHIP_SELF', 'An entity cannot be related to itself');
    const permissions = [...new Set(input.permissions ?? [])];
    if (permissions.some((p) => !(rule.permissions as readonly string[]).includes(p))) throw badRequest('RELATIONSHIP_PERMISSION_NOT_ALLOWED', 'This relationship type cannot carry one of the permissions');
    if (rule.evidenceRequired && !input.evidenceRef) throw badRequest('RELATIONSHIP_EVIDENCE_REQUIRED', 'Evidence is required for this relationship');
    if (rule.agreementRequired && !input.agreementRef) throw badRequest('RELATIONSHIP_AGREEMENT_REQUIRED', 'An agreement reference is required');
    if (rule.expiryRequired && !input.validTo) throw badRequest('RELATIONSHIP_EXPIRY_REQUIRED', 'This relationship must have an end date');
    const purposes = (input.restrictions as { purposes?: unknown } | undefined)?.purposes;
    if (purposes !== undefined && (!Array.isArray(purposes) || purposes.some((p) => !(PURPOSES as readonly string[]).includes(p as string)))) throw badRequest('RELATIONSHIP_PURPOSE_UNKNOWN', 'Unknown purpose restriction');
    // Q-809 (founder ruling 2026-12-30): CLINICAL is rejected in familyScope for every type; a relationship never grants clinical-record access.
    const familyScopeError = familyScopeWriteError(input.type, permissions, input.restrictions);
    if (familyScopeError === 'RELATIONSHIP_FAMILY_SCOPE_INVALID') throw badRequest(familyScopeError, 'familyScope must be a short list of PAY or SCHEDULE');
    if (familyScopeError === 'RELATIONSHIP_CLINICAL_SCOPE_NOT_ALLOWED') throw badRequest(familyScopeError, 'A relationship cannot carry CLINICAL family scope; clinical access is decided by the clinical-access owner');
    const validFrom = input.validFrom ? new Date(input.validFrom) : new Date();
    const validTo = input.validTo ? new Date(input.validTo) : null;
    if (validTo && (validTo <= validFrom || validTo <= new Date())) throw badRequest('RELATIONSHIP_DATES_INVALID', 'The end date must be after the start and in the future');
    await Promise.all([this.assertUsable(u, input.source), this.assertUsable(u, input.target)]);

    const [isSource, isTarget] = await Promise.all([this.support.controls(this.prisma, u.sub, input.source), this.support.controls(this.prisma, u.sub, input.target)]);
    const side = isSource && isTarget ? 'BOTH' : isSource ? 'SOURCE' : isTarget ? 'TARGET' : isOps(u) ? 'OPS' : null;
    if (!side) throw forbidden('RELATIONSHIP_NOT_YOURS', 'You can only request relationships for yourself or an organisation you manage');
    // Operations cannot consent for either party; they only record the types they verify themselves.
    if (side === 'OPS' && rule.approval === 'COUNTERPARTY') throw forbidden('RELATIONSHIP_PARTY_REQUIRED', 'One of the two parties has to ask for this relationship');
    // Types that operations verify against evidence need no such check: the verifier decides.
    if (side !== 'OPS' && rule.approval === 'COUNTERPARTY' && permissions.some((p) => DELEGATING.includes(p))) await this.assertMayDelegate(u, input.target);

    // One person on both sides cannot be their own counterparty: operations decide instead.
    const status: Status = rule.approval === 'OPS' || side === 'BOTH' ? 'UNDER_VERIFICATION' : 'PENDING_COUNTERPARTY';
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.identityRelationship.create({
          data: {
            type: input.type, sourceKind: input.source.kind, sourceId: input.source.id, targetKind: input.target.kind, targetId: input.target.id,
            branchId: input.branchId ?? null, allBranches: input.allBranches ?? false, market: input.market ?? 'EG', permissions,
            restrictions: (input.restrictions ?? {}) as Prisma.InputJsonValue, agreementRef: input.agreementRef ?? null, evidenceRef: input.evidenceRef ?? null,
            validFrom, validTo, status, requestedBy: u.sub, requestedSide: side,
          },
        });
        await this.support.record(tx, u, { subjectType: 'RELATIONSHIP', subjectId: row.id, version: 1, from: null, to: status, refs: { type: row.type } });
        return view(row);
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw conflict('RELATIONSHIP_ALREADY_OPEN', 'An open relationship of this type already exists');
      throw e;
    }
  }

  /** Owners and representatives (verified by operations) may hand out management or finance access; a delegated manager may not. */
  private async assertMayDelegate(u: AuthUser, target: Ref) {
    if (target.kind !== 'ORGANIZATION') return;
    const subjects = await this.support.subjectsOf(this.prisma, u.sub);
    const at = new Date();
    const top = await this.prisma.identityRelationship.findFirst({
      where: { type: { in: ['OWNS', 'REPRESENTS'] }, targetKind: 'ORGANIZATION', targetId: target.id, status: 'ACTIVE', validFrom: { lte: at }, OR: [{ validTo: null }, { validTo: { gt: at } }], AND: { OR: subjects.map((s) => ({ sourceKind: s.kind, sourceId: s.id })) } },
    });
    if (!top) throw forbidden('RELATIONSHIP_CANNOT_DELEGATE', 'Only an owner or authorised representative can grant this access');
  }

  /** Both parties and operations see a relationship; anyone else gets the same answer as for an unknown id. */
  private async visible(u: AuthUser, id: string) {
    const row = await this.prisma.identityRelationship.findUnique({ where: { id } });
    if (!row) throw notFound('RELATIONSHIP_NOT_FOUND', 'Relationship not found');
    const [isSource, isTarget] = await Promise.all([this.support.controls(this.prisma, u.sub, src(row)), this.support.controls(this.prisma, u.sub, tgt(row))]);
    if (!isSource && !isTarget && !isOps(u)) throw notFound('RELATIONSHIP_NOT_FOUND', 'Relationship not found');
    return { row, isSource, isTarget };
  }

  async get(u: AuthUser, id: string) {
    const { row } = await this.visible(u, id);
    const history = await this.prisma.identityChangeEvent.findMany({ where: { subjectType: 'RELATIONSHIP', subjectId: id }, orderBy: { version: 'asc' } });
    return { ...view(row), history };
  }

  /** Without a reference: everything about the caller. With one: only if the caller speaks for it (or operations). */
  async list(u: AuthUser, ref?: Ref) {
    let refs: Ref[];
    if (ref) {
      if (!isOps(u) && !(await this.support.controls(this.prisma, u.sub, ref))) throw notFound('IDENTITY_ENTITY_NOT_FOUND', 'Nothing to show for this reference');
      refs = [ref];
    } else refs = await this.support.subjectsOf(this.prisma, u.sub);
    const rows = await this.prisma.identityRelationship.findMany({
      where: { OR: refs.flatMap((r) => [{ sourceKind: r.kind, sourceId: r.id }, { targetKind: r.kind, targetId: r.id }]) }, orderBy: { createdAt: 'desc' }, take: 200,
    });
    const names = await this.support.names(this.prisma, rows.flatMap((r) => [src(r), tgt(r)]));
    // `side` tells the screen which actions to offer; the services decide again on every write.
    const mine = new Set(refs.map((r) => `${r.kind}:${r.id}`));
    return rows.map((r) => ({
      ...view(r), source: names.get(`${r.sourceKind}:${r.sourceId}`) ?? null, target: names.get(`${r.targetKind}:${r.targetId}`) ?? null,
      side: mine.has(`${r.sourceKind}:${r.sourceId}`) ? 'SOURCE' : 'TARGET', mayDecide: r.status === 'PENDING_COUNTERPARTY' && r.requestedBy !== u.sub && mine.has(r.requestedSide === 'SOURCE' ? `${r.targetKind}:${r.targetId}` : `${r.sourceKind}:${r.sourceId}`),
    }));
  }

  private async move(u: AuthUser, row: Row, to: Status, version: number, reason: string | null, extra: Prisma.IdentityRelationshipUpdateManyMutationInput = {}) {
    if (!canMove(row.status, to)) throw conflict('RELATIONSHIP_TRANSITION_INVALID', `A ${row.status.toLowerCase()} relationship cannot become ${to.toLowerCase()}`);
    return this.prisma.$transaction(async (tx) => {
      // The version the caller saw must still be current: a stale approval can never undo a later revocation.
      const changed = await tx.identityRelationship.updateMany({ where: { id: row.id, version, status: row.status }, data: { status: to, version: { increment: 1 }, reason, ...extra } });
      if (!changed.count) throw conflict('RELATIONSHIP_CHANGED', 'The relationship changed since you read it');
      await this.support.record(tx, u, { subjectType: 'RELATIONSHIP', subjectId: row.id, version: version + 1, from: row.status, to, reason, refs: { type: row.type } });
      await this.support.notify(tx, src(row), `RELATIONSHIP_${to}`, { type: 'RELATIONSHIP', id: row.id }, `rel:${row.id}:${version + 1}`);
      return view(await tx.identityRelationship.findUniqueOrThrow({ where: { id: row.id } }));
    });
  }

  async decide(u: AuthUser, id: string, input: { decision: 'APPROVE' | 'REJECT'; version: number; reason?: string }) {
    const { row, isSource, isTarget } = await this.visible(u, id);
    if (row.status !== 'PENDING_COUNTERPARTY' && row.status !== 'UNDER_VERIFICATION') throw conflict('RELATIONSHIP_NOT_PENDING', 'The relationship is not waiting for a decision');
    if (row.requestedBy === u.sub) throw forbidden('RELATIONSHIP_SELF_APPROVAL', 'The requester cannot decide their own request');
    if (row.status === 'PENDING_COUNTERPARTY') {
      const counterparty = row.requestedSide === 'SOURCE' ? isTarget : isSource;
      if (!counterparty) throw forbidden('RELATIONSHIP_COUNTERPARTY_REQUIRED', 'Only the other party can decide this request');
    } else {
      if (!isOps(u)) throw forbidden('RELATIONSHIP_VERIFIER_REQUIRED', 'Platform operations verify this relationship');
      if (isSource) throw forbidden('RELATIONSHIP_SELF_APPROVAL', 'You cannot verify a relationship about yourself');
    }
    return this.move(u, row, input.decision === 'APPROVE' ? 'ACTIVE' : 'REJECTED', input.version, input.reason ?? null, { decidedBy: u.sub, decidedAt: new Date() });
  }

  /**
   * Ownership, representation, operation and anything carrying management or finance access is not a delegated manager's to switch off:
   * only operations, the person it is about, or an owner or representative of the organisation.
   */
  private async assertMayChange(u: AuthUser, row: Row, isSource: boolean) {
    const protectedRow = typeRule(row.type)?.approval === 'OPS' || row.permissions.some((p) => DELEGATING.includes(p));
    if (!protectedRow || isOps(u) || (isSource && row.sourceKind !== 'ORGANIZATION')) return;
    await this.assertMayDelegate(u, row.targetKind === 'ORGANIZATION' ? tgt(row) : src(row));
  }

  /** Either party or operations may suspend or end. Lifting a suspension is reserved to whoever imposed it, or operations. */
  async change(u: AuthUser, id: string, input: { status: 'SUSPENDED' | 'ACTIVE' | 'REVOKED' | 'TERMINATED'; version: number; reason: string }) {
    const { row, isSource } = await this.visible(u, id);
    await this.assertMayChange(u, row, isSource);
    if (input.status === 'ACTIVE') {
      if (row.status !== 'SUSPENDED') throw conflict('RELATIONSHIP_TRANSITION_INVALID', 'Only a suspended relationship can be reinstated');
      if (row.suspendedBy !== u.sub && !(isOps(u) && !isSource)) throw forbidden('RELATIONSHIP_REINSTATE_DENIED', 'Only whoever suspended it, or operations, can reinstate it');
    }
    return this.move(u, row, input.status, input.version, input.reason, input.status === 'SUSPENDED' ? { suspendedBy: u.sub } : {});
  }
}
