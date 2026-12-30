import { Injectable, Logger, OnModuleDestroy, OnModuleInit, Inject, Optional } from '@nestjs/common';
import { OWNER_ACCESS_FLOW, runOwnerAccessTx, type OwnerAccessFlow } from '../service-ports/service-ports-public';
import type { AuthUser } from '../common/auth';
import { cfg } from '../common/config';
import { conflict, forbidden, notFound } from '../common/errors';
import { FlagsService } from '../control-plane/control-plane-public';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { IdentitySupport } from './identity-support.service';
import { isLive, OPEN_STATUSES, PERMISSIONS, carryOverFamilyScope } from './relationship-rules';
import { PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess } from '../common/ports/owner-reads.port';

/** Reminder points, in days before expiry; the nearest one reached is the one noted. */
const REMIND_DAYS = [7, 30, 60];
const day = 86400_000;

/** What happens after a relationship exists: queues, disputes, ownership changes, closure, merges and expiry reminders. */
@Injectable()
export class IdentityLifecycleService implements OnModuleInit, OnModuleDestroy {
  private readonly log = new Logger('identity-lifecycle');
  private timer?: NodeJS.Timeout;
  constructor(private readonly prisma: PrismaService, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess, private readonly support: IdentitySupport, private readonly flags: FlagsService, private readonly zoneReads: ZoneReads, @Optional() @Inject(OWNER_ACCESS_FLOW) private readonly ownerFlow?: OwnerAccessFlow) {}

  onModuleInit() {
    if (!cfg().jobsEnabled) return;
    this.timer = setInterval(() => void this.flags.isEnabled('kiorly.identity_relationships').then((on) => (on ? this.sweep() : null)).catch((e) => this.log.warn(`sweep failed: ${(e as Error).message}`)), 6 * 3600_000);
    this.timer.unref();
  }
  onModuleDestroy() { if (this.timer) clearInterval(this.timer); }

  async sweep(at = new Date()) {
    const soon = new Date(at.getTime() + REMIND_DAYS[REMIND_DAYS.length - 1] * day);
    const [credentials, relationships] = await Promise.all([
      this.prisma.identityCredential.findMany({ where: { status: 'VERIFIED', expiresAt: { gt: at, lte: soon } } }),
      this.prisma.identityRelationship.findMany({ where: { status: 'ACTIVE', validTo: { gt: at, lte: soon } } }),
    ]);
    const point = (end: Date) => REMIND_DAYS.find((d) => end.getTime() - at.getTime() <= d * day)!;
    for (const c of credentials) await this.support.notify(this.prisma, { kind: c.subjectKind, id: c.subjectId }, 'CREDENTIAL_EXPIRING', { type: 'CREDENTIAL', id: c.id }, `exp:cred:${c.id}:${point(c.expiresAt!)}`, c.expiresAt);
    for (const r of relationships) await this.support.notify(this.prisma, { kind: r.sourceKind, id: r.sourceId }, 'RELATIONSHIP_EXPIRING', { type: 'RELATIONSHIP', id: r.id }, `exp:rel:${r.id}:${point(r.validTo!)}`, r.validTo);
    return { credentials: credentials.length, relationships: relationships.length };
  }

  async mine(u: AuthUser) {
    const subjects = await this.support.subjectsOf(this.prisma, u.sub);
    const mineRels = await this.prisma.identityRelationship.findMany({ where: { sourceKind: 'ACCOUNT', sourceId: u.sub, status: 'ACTIVE', permissions: { has: 'MANAGE_RELATIONSHIPS' } } });
    // Notices also reach whoever manages the organisation they are about.
    const recipients = [...subjects, ...mineRels.map((r) => ({ kind: r.targetKind, id: r.targetId }))];
    const [notices, claims, waiting] = await Promise.all([
      this.prisma.identityNotice.findMany({ where: { OR: recipients.map((r) => ({ recipientKind: r.kind, recipientId: r.id })) }, orderBy: { createdAt: 'desc' }, take: 50 }),
      this.prisma.identityAccountClaim.findMany({ where: { claimedBy: u.sub }, select: { id: true, status: true, facilityId: true, confirmedAt: true, createdAt: true }, orderBy: { createdAt: 'desc' }, take: 20 }),
      this.prisma.identityAccountClaim.findMany({ where: { status: 'PENDING_REVIEW', facilityId: { not: null }, confirmedBy: null, claimedBy: { not: u.sub } }, select: { id: true, facilityId: true, practitionerId: true }, take: 100 }),
    ]);
    const confirm = [];
    for (const w of waiting) if (await this.support.controls(this.prisma, u.sub, { kind: 'FACILITY', id: w.facilityId! })) confirm.push(w);
    const names = await this.support.names(this.prisma, confirm.map((w) => ({ kind: 'PRACTITIONER', id: w.practitionerId })));
    return { accountSub: u.sub, notices, claims, toConfirm: confirm.map((w) => ({ ...w, practitioner: names.get(`PRACTITIONER:${w.practitionerId}`) ?? null })) };
  }

  async markRead(u: AuthUser, id: string) {
    const visible = (await this.mine(u)).notices.some((n) => n.id === id);
    if (!visible) throw notFound('NOTICE_NOT_FOUND', 'Notice not found');
    await this.prisma.identityNotice.update({ where: { id }, data: { readAt: new Date() } });
    return { id, read: true };
  }

  /**
   * The places the caller may choose to work in: each organisation, and within it the facilities it operates and its branches,
   * with exactly what the caller may do there today. Choosing one is only a selection; every write is decided again.
   */
  async contexts(u: AuthUser) {
    const subjects = await this.support.subjectsOf(this.prisma, u.sub);
    const now = new Date();
    const mine = (await this.prisma.identityRelationship.findMany({ where: { OR: subjects.map((s) => ({ sourceKind: s.kind, sourceId: s.id })) } })).filter((r) => isLive(r, now));
    const ids = (kind: string) => [...new Set(mine.filter((r) => r.targetKind === kind).map((r) => r.targetId))];
    // A grant on a branch or a facility leads to the organisation that operates it.
    const operatedBy = await this.prisma.identityRelationship.findMany({ where: { type: 'OPERATES', status: 'ACTIVE', targetId: { in: [...ids('FACILITY'), ...ids('BRANCH')] } } });
    const orgIds = [...new Set([...ids('ORGANIZATION'), ...operatedBy.filter((r) => isLive(r, now)).map((r) => r.sourceId)])].slice(0, 50);
    const allowedIn = async (context: { organizationId: string; facilityId?: string; branchId?: string }) => {
      const out: string[] = [];
      for (const p of PERMISSIONS) if ((await this.support.authorize(this.prisma, u.sub, p, context)).allowed) out.push(p);
      return out;
    };
    const organizations = [];
    for (const organizationId of orgIds) {
      const operates = (await this.prisma.identityRelationship.findMany({ where: { type: 'OPERATES', sourceKind: 'ORGANIZATION', sourceId: organizationId, status: 'ACTIVE' } })).filter((r) => isLive(r, now));
      const branches = await this.zoneReads.of('RegistryBranch').findMany({ where: { organizationId }, select: { id: true }, take: 100 });
      const places = [
        ...operates.map((o) => ({ kind: o.targetKind, id: o.targetId })),
        ...branches.map((b) => ({ kind: 'BRANCH', id: b.id })).filter((b) => !operates.some((o) => o.targetId === b.id)),
      ];
      const names = await this.support.names(this.prisma, [{ kind: 'ORGANIZATION', id: organizationId }, ...places]);
      const sites = [];
      for (const s of places) {
        const permissions = await allowedIn(s.kind === 'FACILITY' ? { organizationId, facilityId: s.id } : { organizationId, branchId: s.id });
        if (permissions.length) sites.push({ kind: s.kind, id: s.id, name: names.get(`${s.kind}:${s.id}`) ?? null, permissions });
      }
      const permissions = await allowedIn({ organizationId });
      if (permissions.length || sites.length) organizations.push({ id: organizationId, name: names.get(`ORGANIZATION:${organizationId}`) ?? null, permissions, sites });
    }
    return { organizations };
  }

  /** The answer is the same whether or not a record matches, so this cannot be used to look people up. */
  async raiseDispute(u: AuthUser, input: { licenceNumber: string; market?: string; evidenceRef: string }) {
    const p = await this.providerAccess.registryPractitioner().findFirst({ where: { licenceNumber: input.licenceNumber, market: input.market ?? 'EG', accountSub: { not: null } } });
    if (p && p.accountSub !== u.sub) {
      await this.prisma.identityAccountDispute.create({ data: { practitionerId: p.id, raisedBy: u.sub, evidenceRef: input.evidenceRef } })
        .catch((e: { code?: string }) => { if (e.code !== 'P2002') throw e; });
    }
    return { status: 'RECEIVED' };
  }

  /** UPHOLD unlinks the record. The rightful person then gets a claim invitation as anyone else would: nothing is linked here. */
  async decideDispute(u: AuthUser, id: string, input: { decision: 'UPHOLD' | 'DISMISS'; version: number; reason: string }) {
    const row = await this.prisma.identityAccountDispute.findUnique({ where: { id } });
    if (!row) throw notFound('DISPUTE_NOT_FOUND', 'Dispute not found');
    if (row.status !== 'OPEN') throw conflict('DISPUTE_CLOSED', 'This dispute is already decided');
    const p = await this.providerAccess.registryPractitioner().findUniqueOrThrow({ where: { id: row.practitionerId } });
    if (row.raisedBy === u.sub || p.accountSub === u.sub) throw forbidden('MAKER_CHECKER_SAME_PRINCIPAL', 'Someone not party to the dispute has to decide it');
    const status = input.decision === 'UPHOLD' ? 'UPHELD' : 'DISMISSED';
    return runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      const changed = await tx.identityAccountDispute.updateMany({ where: { id, version: input.version, status: 'OPEN' }, data: { status, decidedBy: u.sub, decidedAt: new Date(), reason: input.reason, version: { increment: 1 } } });
      if (!changed.count) throw conflict('DISPUTE_CHANGED', 'The dispute changed since you read it');
      // identity-core: replace with provider-registry unlinkAccount() when it is published.
      if (status === 'UPHELD' && p.accountSub) await this.providerAccess.registryPractitioner(tx).updateMany({ where: { id: p.id, accountSub: p.accountSub }, data: { accountSub: null } });
      await tx.auditLog.create({ data: { actor: u.sub, action: `identity.dispute_${status.toLowerCase()}`, resource: 'IdentityAccountDispute', resourceId: id, metadata: { practitionerId: p.id, reason: input.reason } } });
      for (const sub of [row.raisedBy, p.accountSub]) if (sub) await this.support.notify(tx, { kind: 'ACCOUNT', id: sub }, `DISPUTE_${status}`, { type: 'DISPUTE', id }, `dispute:${id}:${sub}`);
      return tx.identityAccountDispute.findUniqueOrThrow({ where: { id } });
    });
  }

  async queue() {
    const [relationships, credentials, claims, disputes, reviewItems] = await Promise.all([
      this.prisma.identityRelationship.findMany({ where: { status: 'UNDER_VERIFICATION' }, orderBy: { createdAt: 'asc' }, take: 100 }),
      this.prisma.identityCredential.findMany({ where: { status: 'SUBMITTED' }, orderBy: { createdAt: 'asc' }, take: 100 }),
      this.prisma.identityAccountClaim.findMany({ where: { status: 'PENDING_REVIEW' }, select: { id: true, practitionerId: true, claimedBy: true, evidenceRef: true, facilityId: true, confirmedAt: true, createdAt: true }, take: 100 }),
      this.prisma.identityAccountDispute.findMany({ where: { status: 'OPEN' }, orderBy: { createdAt: 'asc' }, take: 100 }),
      this.prisma.identityReviewItem.findMany({ where: { status: 'OPEN' }, orderBy: { createdAt: 'asc' }, take: 100 }),
    ]);
    const names = await this.support.names(this.prisma, [
      ...relationships.flatMap((r) => [{ kind: r.sourceKind, id: r.sourceId }, { kind: r.targetKind, id: r.targetId }]),
      ...credentials.map((c) => ({ kind: c.subjectKind, id: c.subjectId })),
      ...claims.map((c) => ({ kind: 'PRACTITIONER', id: c.practitionerId })),
      ...disputes.map((d) => ({ kind: 'PRACTITIONER', id: d.practitionerId })),
    ]);
    const n = (kind: string, id: string) => names.get(`${kind}:${id}`) ?? null;
    return {
      relationships: relationships.map((r) => ({ ...r, source: n(r.sourceKind, r.sourceId), target: n(r.targetKind, r.targetId) })),
      credentials: credentials.map((c) => ({ ...c, subject: n(c.subjectKind, c.subjectId) })),
      claims: claims.map((c) => ({ ...c, practitioner: n('PRACTITIONER', c.practitionerId) })),
      disputes: disputes.map((d) => ({ ...d, practitioner: n('PRACTITIONER', d.practitionerId) })),
      reviewItems,
    };
  }

  async resolveItem(u: AuthUser, id: string, resolution: string) {
    const changed = await this.prisma.identityReviewItem.updateMany({ where: { id, status: 'OPEN' }, data: { status: 'RESOLVED', resolution, resolvedBy: u.sub, resolvedAt: new Date() } });
    if (!changed.count) throw conflict('REVIEW_ITEM_NOT_OPEN', 'This item is not open');
    return this.prisma.identityReviewItem.findUniqueOrThrow({ where: { id } });
  }

  private async organization(id: string) {
    const o = await this.providerAccess.masterOrganization().findUnique({ where: { id } });
    if (!o) throw notFound('IDENTITY_ENTITY_NOT_FOUND', 'Unknown organization reference');
    return o;
  }

  /** Ends the rows and writes their history, inside the caller's transaction. */
  private async end(tx: Parameters<IdentitySupport['record']>[0], u: AuthUser, where: object, reason: string) {
    const rows = await tx.identityRelationship.findMany({ where: { ...where, status: { in: OPEN_STATUSES } } });
    for (const r of rows) {
      await tx.identityRelationship.update({ where: { id: r.id }, data: { status: 'TERMINATED', version: { increment: 1 }, reason } });
      await this.support.record(tx, u, { subjectType: 'RELATIONSHIP', subjectId: r.id, version: r.version + 1, from: r.status, to: 'TERMINATED', reason, refs: { type: r.type } });
      await this.support.notify(tx, { kind: r.sourceKind, id: r.sourceId }, 'RELATIONSHIP_TERMINATED', { type: 'RELATIONSHIP', id: r.id }, `rel:${r.id}:${r.version + 1}`);
    }
    return rows;
  }

  /** The new owner asked with evidence; a different person here approves, and earlier owners and representatives end in the same step. */
  async transfer(u: AuthUser, organizationId: string, input: { relationshipId: string; version: number; reason: string }) {
    await this.organization(organizationId);
    const next = await this.prisma.identityRelationship.findUnique({ where: { id: input.relationshipId } });
    if (!next || next.type !== 'OWNS' || next.targetKind !== 'ORGANIZATION' || next.targetId !== organizationId || next.status !== 'UNDER_VERIFICATION') throw conflict('TRANSFER_NOT_PENDING', 'There is no pending ownership request for this organisation');
    if (next.requestedBy === u.sub || (await this.support.controls(this.prisma, u.sub, { kind: next.sourceKind, id: next.sourceId }))) throw forbidden('MAKER_CHECKER_SAME_PRINCIPAL', 'A different person has to approve the transfer');
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.identityRelationship.updateMany({ where: { id: next.id, version: input.version, status: 'UNDER_VERIFICATION' }, data: { status: 'ACTIVE', version: { increment: 1 }, decidedBy: u.sub, decidedAt: new Date(), reason: input.reason } });
      if (!changed.count) throw conflict('RELATIONSHIP_CHANGED', 'The relationship changed since you read it');
      await this.support.record(tx, u, { subjectType: 'RELATIONSHIP', subjectId: next.id, version: input.version + 1, from: next.status, to: 'ACTIVE', reason: input.reason, refs: { type: 'OWNS' } });
      const ended = await this.end(tx, u, { id: { not: next.id }, targetKind: 'ORGANIZATION', targetId: organizationId, type: { in: ['OWNS', 'REPRESENTS'] }, NOT: { sourceKind: next.sourceKind, sourceId: next.sourceId } }, input.reason);
      return { ownerRelationshipId: next.id, ended: ended.map((r) => r.id) };
    });
  }

  async close(u: AuthUser, organizationId: string, reason: string) {
    const o = await this.organization(organizationId);
    if (o.status === 'CLOSED' || o.status === 'MERGED') throw conflict('ORGANIZATION_ALREADY_CLOSED', 'This organisation is already closed or merged');
    return runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
      await this.providerAccess.masterOrganization(tx).update({ where: { id: organizationId }, data: { status: 'CLOSED' } });
      const ended = await this.end(tx, u, { OR: [{ sourceKind: 'ORGANIZATION', sourceId: organizationId }, { targetKind: 'ORGANIZATION', targetId: organizationId }] }, reason);
      await tx.auditLog.create({ data: { actor: u.sub, action: 'identity.organization_closed', resource: 'MasterOrganization', resourceId: organizationId, metadata: { reason, ended: ended.length } } });
      return { organizationId, status: 'CLOSED', ended: ended.map((r) => r.id) };
    });
  }

  /** A merge in the registry never moves access by itself: the old links end and are proposed again for verification. */
  async carryOver(u: AuthUser, organizationId: string, reason: string) {
    const o = await this.organization(organizationId);
    if (o.status !== 'MERGED' || !o.mergedIntoId) throw conflict('ORGANIZATION_NOT_MERGED', 'This organisation has not been merged');
    const into = o.mergedIntoId;
    return this.prisma.$transaction(async (tx) => {
      const ended = await this.end(tx, u, { OR: [{ sourceKind: 'ORGANIZATION', sourceId: organizationId }, { targetKind: 'ORGANIZATION', targetId: organizationId }] }, reason);
      const proposed: string[] = [];
      for (const r of ended.filter((x) => x.status === 'ACTIVE')) {
        const sourceId = r.sourceKind === 'ORGANIZATION' && r.sourceId === organizationId ? into : r.sourceId;
        const targetId = r.targetKind === 'ORGANIZATION' && r.targetId === organizationId ? into : r.targetId;
        if (r.sourceKind === r.targetKind && sourceId === targetId) continue;
        if (await tx.identityRelationship.findFirst({ where: { type: r.type, sourceKind: r.sourceKind, sourceId, targetKind: r.targetKind, targetId, status: { in: OPEN_STATUSES } } })) continue;
        const carried = carryOverFamilyScope(r.restrictions ?? {});
        const row = await tx.identityRelationship.create({
          data: { type: r.type, sourceKind: r.sourceKind, sourceId, targetKind: r.targetKind, targetId, branchId: r.branchId, allBranches: r.allBranches, market: r.market, permissions: r.permissions, restrictions: carried.restrictions as NonNullable<typeof r.restrictions>, agreementRef: r.agreementRef, evidenceRef: r.evidenceRef, validTo: r.validTo, status: 'UNDER_VERIFICATION', requestedBy: u.sub, requestedSide: 'OPS' },
        });
        await this.support.record(tx, u, { subjectType: 'RELATIONSHIP', subjectId: row.id, version: 1, from: null, to: 'UNDER_VERIFICATION', reason, refs: { type: row.type, carriedFrom: r.id } });
        // Founder ruling 2026-12-30: a prohibited scope removed from the new record is documented, never silent. The superseded row is untouched.
        if (carried.clinicalRemoved || carried.invalidRemoved > 0) {
          await tx.auditLog.create({ data: { actor: u.sub, action: 'identity.relationship_family_scope_corrected', resource: 'IdentityRelationship', resourceId: row.id, metadata: { carriedFrom: r.id, type: row.type, removed: carried.clinicalRemoved ? ['CLINICAL'] : [], invalidRemoved: carried.invalidRemoved, reason } } });
        }
        proposed.push(row.id);
      }
      return { into, ended: ended.map((r) => r.id), proposed };
    });
  }

  /** Read only. Local memberships that products keep and that no canonical relationship mirrors yet; a person decides what to request. */
  async unmappedMemberships() {
    const [agency, scopes, rels] = await Promise.all([
      this.zoneReads.of('TravelAgencyMember').findMany({ where: { active: true }, take: 500 }),
      this.zoneReads.of('SurgicalActorScope').findMany({ where: { active: true }, take: 500 }),
      this.prisma.identityRelationship.findMany({ where: { sourceKind: 'ACCOUNT', status: 'ACTIVE' }, select: { sourceId: true, targetId: true } }),
    ]);
    const known = new Set(rels.map((r) => `${r.sourceId}:${r.targetId}`));
    return {
      memberships: [
        ...agency.map((m) => ({ source: 'TRAVEL_AGENCY', accountSub: m.sub, localRef: m.agencyId, role: m.role })),
        ...scopes.map((s) => ({ source: `SURGICAL_${s.kind}`, accountSub: s.sub, localRef: s.ref, role: s.kind })),
      ].filter((m) => !known.has(`${m.accountSub}:${m.localRef}`)),
    };
  }
}
