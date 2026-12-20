import { Injectable, Inject } from '@nestjs/common';
import { Prisma } from '@kiorly/prisma-client';
import type { AuthUser } from '../common/auth';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxService } from '../outbox/outbox-public';
import { decide, type AccessContext, type Decision, type GrantFact } from './authorization';
import { DELEGABLE, isLive, type EntityKind, type Permission } from './relationship-rules';
import { PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess } from '../common/ports/owner-reads.port';

export type Db = Prisma.TransactionClient | PrismaService;
export interface Ref { kind: string; id: string }
export const OPS = ['ops_admin', 'super_admin'];
export const isOps = (u: AuthUser) => u.roles.some((r) => OPS.includes(r));

/** Facts read fresh from the database on every call, so a revocation applies to the very next request whatever the token says. */
@Injectable()
export class IdentitySupport {
  constructor(private readonly prisma: PrismaService, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess, private readonly outbox: OutboxService) {}

  /** The account and the practitioner record linked to it. */
  async subjectsOf(db: Db, sub: string): Promise<Ref[]> {
    const p = await this.providerAccess.registryPractitioner(db).findUnique({ where: { accountSub: sub }, select: { id: true } });
    return [{ kind: 'ACCOUNT', id: sub }, ...(p ? [{ kind: 'PRACTITIONER', id: p.id }] : [])];
  }

  async authorize(db: Db, sub: string, permission: Permission, context: AccessContext, at = new Date(), purpose?: string): Promise<Decision> {
    const dead = await this.contextBlock(db, context);
    if (dead) return { allowed: false, reasons: [dead], relationshipIds: [] };
    const operates = context.organizationId
      ? ((await db.identityRelationship.findMany({ where: { type: 'OPERATES', sourceKind: 'ORGANIZATION', sourceId: context.organizationId } })) as GrantFact[])
      : [];
    const own = async (who: string) => {
      const subjects = await this.subjectsOf(db, who);
      const grants = (await db.identityRelationship.findMany({ where: { OR: subjects.map((s) => ({ sourceKind: s.kind, sourceId: s.id })) } })) as GrantFact[];
      return decide({ subjects, permission, context, grants, operates, purpose }, at);
    };
    const direct = await own(sub);
    if (direct.allowed || !DELEGABLE.includes(permission)) return direct;
    // Delegated access: the delegate gets what the delegator holds today, one hop only.
    const delegations = await db.identityRelationship.findMany({ where: { type: 'DELEGATED_ACCESS', sourceKind: 'ACCOUNT', sourceId: sub } });
    for (const d of delegations.filter((x) => isLive(x, at) && x.permissions.includes(permission))) {
      const theirs = await own(d.targetId);
      if (theirs.allowed) return { allowed: true, reasons: [], relationshipIds: [d.id, ...theirs.relationshipIds] };
    }
    return direct;
  }

  /** A closed, suspended or merged organisation, facility or branch authorizes nothing, whatever the relationships say. */
  private async contextBlock(db: Db, c: AccessContext): Promise<string | null> {
    const dead = ['CLOSED', 'SUSPENDED', 'MERGED'];
    const found = await Promise.all([
      c.organizationId ? this.providerAccess.masterOrganization(db).findUnique({ where: { id: c.organizationId }, select: { status: true } }).then((r) => ['ORGANIZATION', r] as const) : null,
      c.facilityId ? this.providerAccess.registryFacility(db).findUnique({ where: { id: c.facilityId }, select: { status: true } }).then((r) => ['FACILITY', r] as const) : null,
      c.branchId ? this.providerAccess.registryBranch(db).findUnique({ where: { id: c.branchId }, select: { status: true } }).then((r) => ['BRANCH', r] as const) : null,
    ]);
    for (const f of found) if (f?.[1] && dead.includes(f[1].status)) return `${f[0]}_${f[1].status}`;
    return null;
  }

  /** Display names for canonical references; accounts stay opaque. */
  async names(db: Db, refs: Ref[]): Promise<Map<string, { nameEn: string; nameAr: string }>> {
    const ids = (k: string) => [...new Set(refs.filter((r) => r.kind === k).map((r) => r.id))];
    const [p, f, o, b] = await Promise.all([
      this.providerAccess.registryPractitioner(db).findMany({ where: { id: { in: ids('PRACTITIONER') } }, select: { id: true, nameEn: true, nameAr: true } }),
      this.providerAccess.registryFacility(db).findMany({ where: { id: { in: ids('FACILITY') } }, select: { id: true, nameEn: true, nameAr: true } }),
      this.providerAccess.masterOrganization(db).findMany({ where: { id: { in: ids('ORGANIZATION') } }, select: { id: true, legalName: true, legalNameAr: true } }),
      this.providerAccess.registryBranch(db).findMany({ where: { id: { in: ids('BRANCH') } }, select: { id: true, nameEn: true, nameAr: true } }),
    ]);
    return new Map([
      ...p.map((x) => [`PRACTITIONER:${x.id}`, { nameEn: x.nameEn, nameAr: x.nameAr }] as const),
      ...f.map((x) => [`FACILITY:${x.id}`, { nameEn: x.nameEn, nameAr: x.nameAr }] as const),
      ...o.map((x) => [`ORGANIZATION:${x.id}`, { nameEn: x.legalName, nameAr: x.legalNameAr }] as const),
      ...b.map((x) => [`BRANCH:${x.id}`, { nameEn: x.nameEn, nameAr: x.nameAr }] as const),
    ]);
  }

  /** An in-app notice only: nothing is sent anywhere. Repeats of the same fact are ignored. */
  async notify(tx: Db, to: Ref, kind: string, ref: { type: string; id: string }, dedupe: string, dueAt?: Date | null) {
    await tx.identityNotice.createMany({ data: [{ recipientKind: to.kind, recipientId: to.id, kind, refType: ref.type, refId: ref.id, dueAt: dueAt ?? null, dedupeKey: dedupe }], skipDuplicates: true });
  }

  /** May `sub` speak for this entity today? Platform operations are handled by the caller, never here. */
  async controls(db: Db, sub: string, ref: Ref): Promise<boolean> {
    switch (ref.kind as EntityKind) {
      case 'ACCOUNT':
        return ref.id === sub;
      case 'PRACTITIONER':
        return !!(await this.providerAccess.registryPractitioner(db).findFirst({ where: { id: ref.id, accountSub: sub }, select: { id: true } }));
      case 'ORGANIZATION':
        return (await this.authorize(db, sub, 'MANAGE_RELATIONSHIPS', { organizationId: ref.id })).allowed;
      case 'FACILITY':
      case 'BRANCH': {
        const operators = await db.identityRelationship.findMany({ where: { type: 'OPERATES', targetKind: ref.kind, targetId: ref.id, status: 'ACTIVE' } });
        const at = new Date();
        for (const o of operators.filter((r) => isLive(r, at))) {
          const where = ref.kind === 'FACILITY' ? { organizationId: o.sourceId, facilityId: ref.id } : { organizationId: o.sourceId, branchId: ref.id };
          if ((await this.authorize(db, sub, 'MANAGE_RELATIONSHIPS', where)).allowed) return true;
        }
        return false;
      }
      default:
        return false;
    }
  }

  /** History row, audit row and outbox record, all inside the caller's transaction. `version` makes consumers ignore stale deliveries. */
  async record(tx: Prisma.TransactionClient, u: AuthUser, c: { subjectType: 'RELATIONSHIP' | 'CREDENTIAL' | 'CLAIM'; subjectId: string; version: number; from: string | null; to: string; reason?: string | null; refs?: Record<string, unknown> }) {
    await tx.identityChangeEvent.create({ data: { subjectType: c.subjectType, subjectId: c.subjectId, version: c.version, fromStatus: c.from, toStatus: c.to, actor: u.sub, reason: c.reason ?? null } });
    await tx.auditLog.create({ data: { actor: u.sub, action: `identity.${c.subjectType.toLowerCase()}_${c.to.toLowerCase()}`, resource: `Identity${c.subjectType}`, resourceId: c.subjectId, metadata: { from: c.from, version: c.version, ...(c.reason ? { reason: c.reason } : {}), ...(c.refs ?? {}) } as Prisma.InputJsonValue } });
    if (c.subjectType !== 'CLAIM') {
      await this.outbox.enqueue(tx, {
        type: c.subjectType === 'RELATIONSHIP' ? 'IdentityRelationshipChanged' : 'IdentityCredentialChanged',
        aggregateType: `Identity${c.subjectType}`, aggregateId: c.subjectId,
        payload: { id: c.subjectId, version: c.version, status: c.to, ...(c.refs ?? {}) }, dedupeKey: `identity:${c.subjectType}:${c.subjectId}:${c.version}`,
      });
    }
  }
}
