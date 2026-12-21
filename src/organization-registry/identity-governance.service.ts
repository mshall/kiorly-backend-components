import { createHash } from 'node:crypto';
import { Injectable, Inject, Optional } from '@nestjs/common';
import { makerChecker } from '@kiorly/engines';
import type { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { Prisma, type IdentityProposal } from '@kiorly/prisma-client';
import { PrismaService, type Tx } from '../prisma/prisma.service';
import { assertDomain, mayManage } from './identity-access';
import { load, record, table, type CanonicalRow, type Db } from './identity-store';
import { ENTITY_TYPES, TABLE, type EntityType } from './identity.types';
import { candidatePairs, legalId, type MatchRecord } from './matching';
import { PROVIDER_OWNED_ACCESS, type ProviderOwnedAccess } from '../common/ports/owner-reads.port';
import { OWNER_ACCESS_FLOW, runOwnerAccessTx, type OwnerAccessFlow } from '../service-ports/service-ports-public';

/** Launch locks: both stay OFF until the founder approves identity merges and migration writes on a deployment. Proposals and dry runs work either way. */
export const mergeEnabled = () => process.env.KX_IDENTITY_MERGE_ENABLED === 'true';
export const migrationApplyEnabled = () => process.env.KX_IDENTITY_MIGRATION_APPLY_ENABLED === 'true';

/** Fields a CORRECTION may change. Status, accounts, merge pointers and verification are never "corrected". */
export const CORRECTABLE: Record<EntityType, string[]> = {
  PRACTITIONER: ['nameEn', 'nameAr', 'displayName', 'titles', 'specialty', 'subSpecialties', 'languages', 'profession', 'licenceAuthority', 'licenceNumber', 'licenceValidTo'],
  ORGANIZATION: ['legalName', 'legalNameAr', 'tradingNames', 'classifications', 'registrationAuthority', 'registrationNumber', 'addresses', 'contacts', 'effectiveFrom'],
  FACILITY: ['nameEn', 'nameAr', 'kind', 'licenceAuthority', 'licenceNumber', 'licenceValidTo', 'organizationId'],
  BRANCH: ['nameEn', 'nameAr', 'timezone', 'address', 'organizationId', 'facilityId'],
  WORKFORCE: ['nameEn', 'nameAr', 'category'],
};

/** Business addresses and contacts are flat lists of short strings with a type; anything else is refused, so documents or free-form blobs cannot be stored. */
const PROFILE_KEYS: Record<string, string[]> = { addresses: ['type', 'line1', 'line2', 'city', 'region', 'country', 'postalCode'], contacts: ['type', 'email', 'phone', 'url'] };
export function assertProfileChanges(changes: Record<string, unknown>) {
  for (const [field, allowed] of Object.entries(PROFILE_KEYS)) {
    if (!(field in changes)) continue;
    const list = changes[field];
    const ok = Array.isArray(list) && list.length <= 20 && list.every((e) => !!e && typeof e === 'object' && !Array.isArray(e)
      && typeof (e as { type?: unknown }).type === 'string' && Object.entries(e).every(([k, v]) => allowed.includes(k) && typeof v === 'string' && v.length <= 200));
    if (!ok) throw badRequest('PROFILE_FIELD_INVALID', `Each ${field} entry needs a type and may only carry: ${allowed.join(', ')}`);
  }
  if ('effectiveFrom' in changes && (typeof changes.effectiveFrom !== 'string' || Number.isNaN(Date.parse(changes.effectiveFrom)))) throw badRequest('PROFILE_FIELD_INVALID', 'effectiveFrom must be a date');
}

const sha = (v: unknown) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

type MergeChanges = { previousStatus: string; mappingIds: string[]; facilityIds: string[]; branchIds: string[]; accountSubMoved: string | null };

@Injectable()
export class IdentityGovernanceService {
  constructor(private readonly prisma: PrismaService, @Inject(PROVIDER_OWNED_ACCESS) private readonly providerAccess: ProviderOwnedAccess, @Optional() @Inject(OWNER_ACCESS_FLOW) private readonly ownerFlow?: OwnerAccessFlow) {}

  /** Propose candidates. Nothing is linked: a person decides each one. */
  async scan(u: AuthUser, t: EntityType) {
    assertDomain(u, t);
    const rows = await table(this.prisma, t).findMany({ where: { status: { notIn: ['MERGED', 'CLOSED'] } }, orderBy: { id: 'asc' } });
    const registrations = await this.providerAccess.identityRegistration().findMany({ where: { entityType: t, status: 'ACTIVE' } });
    const pairs = candidatePairs(t, rows as MatchRecord[], registrations);
    let created = 0;
    for (const c of pairs) {
      const r = await this.prisma.identityDuplicateCandidate.createMany({ data: [{ entityType: t, aId: c.aId, bId: c.bId, strength: c.strength, reasons: c.reasons }], skipDuplicates: true });
      created += r.count; // a dismissed pair is not reopened
    }
    await record(this.prisma, u, 'duplicate_scan', t, '', { created, pairs: pairs.length });
    return { entityType: t, pairs: pairs.length, created };
  }

  candidates(u: AuthUser, t: EntityType, status = 'OPEN') {
    assertDomain(u, t);
    return this.prisma.identityDuplicateCandidate.findMany({ where: { entityType: t, status }, orderBy: [{ strength: 'asc' }, { createdAt: 'asc' }], take: 200 });
  }

  async dismiss(u: AuthUser, id: string, note: string) {
    const c = await this.prisma.identityDuplicateCandidate.findUnique({ where: { id } });
    if (!c) throw notFound('CANDIDATE_NOT_FOUND', 'Duplicate candidate not found');
    assertDomain(u, c.entityType as EntityType);
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.identityDuplicateCandidate.updateMany({ where: { id, status: 'OPEN' }, data: { status: 'DISMISSED', decidedBy: u.sub, decidedAt: new Date(), note } });
      if (!changed.count) throw conflict('CANDIDATE_NOT_OPEN', 'This candidate was already decided');
      await record(tx, u, 'duplicate_dismissed', c.entityType, c.aId, { other: c.bId, note });
      return tx.identityDuplicateCandidate.findUniqueOrThrow({ where: { id } });
    });
  }

  async proposeMerge(u: AuthUser, t: EntityType, sourceId: string, targetId: string, reason: string, evidenceRefs: string[]) {
    assertDomain(u, t);
    const [s, d] = await this.assertMergeable(this.prisma, t, sourceId, targetId);
    return this.create(u, 'MERGE', t, { sourceId, targetId, versions: [s.updatedAt.toISOString(), d.updatedAt.toISOString()] }, reason, evidenceRefs);
  }

  async proposeUnmerge(u: AuthUser, mergeRecordId: string, reason: string, evidenceRefs: string[]) {
    const m = await this.prisma.identityMergeRecord.findUnique({ where: { id: mergeRecordId } });
    if (!m) throw notFound('MERGE_NOT_FOUND', 'Merge record not found');
    assertDomain(u, m.entityType as EntityType);
    if (m.undoneAt) throw conflict('MERGE_ALREADY_UNDONE', 'This merge was already undone');
    return this.create(u, 'UNMERGE', m.entityType as EntityType, { mergeRecordId, sourceId: m.sourceId, targetId: m.targetId }, reason, evidenceRefs);
  }

  async proposeCorrection(u: AuthUser, t: EntityType, id: string, changes: Record<string, unknown>, reason: string, evidenceRefs: string[]) {
    assertDomain(u, t);
    const row = await load(this.prisma, t, id);
    if (row.status === 'MERGED') throw conflict('REGISTRY_RECORD_MERGED', 'Correct the surviving record');
    const keys = Object.keys(changes);
    const refused = keys.filter((k) => !CORRECTABLE[t].includes(k));
    if (!keys.length || refused.length) throw badRequest('FIELD_NOT_CORRECTABLE', 'Only listed identity fields can be corrected', { refused });
    assertProfileChanges(changes);
    return this.create(u, 'CORRECTION', t, { id, changes, versions: [row.updatedAt.toISOString()] }, reason, evidenceRefs);
  }

  async openDispute(u: AuthUser, t: EntityType, id: string, reason: string, evidenceRefs: string[]) {
    assertDomain(u, t);
    await load(this.prisma, t, id);
    try {
      return await this.prisma.$transaction(async (tx) => {
        const row = await tx.identityDispute.create({ data: { entityType: t, entityId: id, reason, evidenceRefs, openedBy: u.sub } });
        await record(tx, u, 'dispute_opened', t, id, { disputeId: row.id, reason });
        return row;
      });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw conflict('IDENTITY_DISPUTE_OPEN', 'This record already has an open dispute');
      throw e;
    }
  }

  /** The finding is recorded; changing the record is a separate correction, unmerge or status decision. */
  async resolveDispute(u: AuthUser, disputeId: string, outcome: 'UPHELD' | 'DISMISSED', resolution: string) {
    const d = await this.prisma.identityDispute.findUnique({ where: { id: disputeId } });
    if (!d) throw notFound('DISPUTE_NOT_FOUND', 'Dispute not found');
    assertDomain(u, d.entityType as EntityType);
    if (d.openedBy === u.sub) throw forbidden('MAKER_CHECKER_SAME_PRINCIPAL', 'The person who opened a dispute cannot close it');
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.identityDispute.updateMany({ where: { id: disputeId, status: 'OPEN' }, data: { status: outcome, resolution, resolvedBy: u.sub, resolvedAt: new Date() } });
      if (!changed.count) throw conflict('DISPUTE_NOT_OPEN', 'This dispute was already closed');
      await record(tx, u, `dispute_${outcome.toLowerCase()}`, d.entityType, d.entityId, { disputeId, resolution });
      return tx.identityDispute.findUniqueOrThrow({ where: { id: disputeId } });
    });
  }

  /** Who legally operates a facility, including the first time: it is an ownership-type fact, so a second person approves it. */
  proposeOperator(u: AuthUser, facilityId: string, organizationId: string, reason: string, evidenceRefs: string[]) {
    return load(this.prisma, 'ORGANIZATION', organizationId).then((o) => {
      if (o.status === 'MERGED' || o.status === 'CLOSED') throw conflict('REGISTRY_RECORD_MERGED', 'This record is merged or closed; use the surviving record');
      return this.proposeCorrection(u, 'FACILITY', facilityId, { organizationId }, reason, evidenceRefs);
    });
  }

  /** Shared with the migration service. The content hash fixes what the checker reviews. */
  create(u: AuthUser, kind: string, entityType: string, payload: Record<string, unknown>, reason: string, evidenceRefs: string[]) {
    if (!evidenceRefs.length) throw badRequest('EVIDENCE_REQUIRED', 'A proposal needs at least one evidence reference');
    return this.prisma.$transaction(async (tx) => {
      const contentHash = sha({ kind, entityType, payload, reason, evidenceRefs });
      const row = await tx.identityProposal.create({ data: { kind, entityType, payload: payload as Prisma.InputJsonValue, reason, evidenceRefs, contentHash, proposedBy: u.sub } });
      await record(tx, u, `proposal_${kind.toLowerCase()}`, entityType, row.id, { reason });
      return row;
    });
  }

  /** Check the maker-checker rules, then claim and execute in ONE transaction: either the proposal is EXECUTED with all its effects, audit and events, or nothing changed. */
  async approve(u: AuthUser, id: string, contentHash: string, execute?: (tx: Tx, p: IdentityProposal) => Promise<Record<string, unknown>>) {
    const p = await this.decidable(u, id);
    if (p.contentHash !== contentHash) throw conflict('PROPOSAL_CONTENT_MISMATCH', 'Review the current proposal and approve exactly what it contains');
    const run = execute ?? this.executorFor(p.kind);
    // Nobody approves a change to their own identity.
    const { id: subjectId, sourceId, targetId } = p.payload as { id?: string; sourceId?: string; targetId?: string };
    for (const ref of [subjectId, sourceId, targetId]) {
      if (ref && (await load(this.prisma, p.entityType as EntityType, ref)).accountSub === u.sub) throw forbidden('IDENTITY_SELF_APPROVAL', 'You cannot approve a change to your own identity record');
    }
    try {
      return await runOwnerAccessTx(this.ownerFlow, this.prisma, async (tx) => {
        const claimed = await tx.identityProposal.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'EXECUTED', decidedBy: u.sub, decidedAt: new Date() } });
        if (!claimed.count) throw conflict('PROPOSAL_NOT_PENDING', 'This proposal was already decided');
        const result = await run(tx, p);
        await record(tx, u, 'proposal_approved', p.entityType, id, { kind: p.kind });
        return tx.identityProposal.update({ where: { id }, data: { result: result as Prisma.InputJsonValue } });
      }, { timeout: 30_000 });
    } catch (e) {
      if ((e as { response?: { code?: string } }).response?.code === 'PROPOSAL_STALE') {
        await this.prisma.identityProposal.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'STALE' } });
      }
      throw e;
    }
  }

  async reject(u: AuthUser, id: string, note: string) {
    const p = await this.decidable(u, id);
    return this.prisma.$transaction(async (tx) => {
      const changed = await tx.identityProposal.updateMany({ where: { id, status: 'PENDING' }, data: { status: 'REJECTED', decidedBy: u.sub, decidedAt: new Date(), result: { note } } });
      if (!changed.count) throw conflict('PROPOSAL_NOT_PENDING', 'This proposal was already decided');
      await record(tx, u, 'proposal_rejected', p.entityType, id, { note });
      return tx.identityProposal.findUniqueOrThrow({ where: { id } });
    });
  }

  private async decidable(u: AuthUser, id: string) {
    const p = await this.prisma.identityProposal.findUnique({ where: { id } });
    if (!p) throw notFound('PROPOSAL_NOT_FOUND', 'Proposal not found');
    assertDomain(u, p.entityType as EntityType);
    const verdict = makerChecker.decideMakerChecker({ state: p.status, makerId: p.proposedBy }, { id: u.sub, qualified: true }, 'PENDING');
    if (!verdict.ok) {
      if (verdict.code === 'MAKER_CANNOT_CHECK') throw forbidden('MAKER_CHECKER_SAME_PRINCIPAL', 'The person who proposed a change cannot decide it');
      throw conflict('PROPOSAL_NOT_PENDING', 'This proposal was already decided');
    }
    return p;
  }

  async proposal(u: AuthUser, id: string) {
    const p = await this.prisma.identityProposal.findUnique({ where: { id } });
    if (!p) throw notFound('PROPOSAL_NOT_FOUND', 'Proposal not found');
    assertDomain(u, p.entityType as EntityType);
    return p;
  }

  /** The governance center's work queues, limited to the domains the caller stewards. Counts and ids only. */
  private executorFor(kind: string) {
    if (kind === 'MERGE') return (tx: Tx, p: IdentityProposal) => this.executeMerge(tx, p);
    if (kind === 'UNMERGE') return (tx: Tx, p: IdentityProposal) => this.executeUnmerge(tx, p);
    if (kind === 'CORRECTION') return (tx: Tx, p: IdentityProposal) => this.executeCorrection(tx, p);
    throw badRequest('PROPOSAL_KIND_ELSEWHERE', 'Migration proposals are approved on the migration route');
  }

  /** Row locks in id order, so two merges touching the same records serialise instead of interleaving. */
  private async lock(tx: Tx, t: EntityType, ids: string[]) {
    await tx.$queryRawUnsafe(`SELECT id FROM "${TABLE[t]}" WHERE id = ANY($1::text[]) ORDER BY id FOR UPDATE`, ids);
  }

  private async assertMergeable(db: Db, t: EntityType, sourceId: string, targetId: string) {
    if (sourceId === targetId) throw badRequest('MERGE_SAME_RECORD', 'A record cannot be merged into itself');
    const [s, d] = [await load(db, t, sourceId), await load(db, t, targetId)];
    if ([s, d].some((r) => r.status === 'MERGED' || r.status === 'CLOSED')) throw conflict('REGISTRY_RECORD_MERGED', 'Merged or closed records cannot be merged');
    if (await db.identityDispute.count({ where: { entityType: t, entityId: { in: [sourceId, targetId] }, status: 'OPEN' } })) throw conflict('IDENTITY_DISPUTE_OPEN', 'Resolve the open dispute before merging');
    if (s.market !== d.market) throw conflict('MERGE_MARKET_MISMATCH', 'Records of different markets are linked by an identifier, not merged');
    const [a, b] = [legalId(t, s), legalId(t, d)];
    if (a && b && a[0] === b[0] && a[1] !== b[1]) throw conflict('DISTINCT_LEGAL_IDENTIFIERS', 'The same authority issued two different numbers; correct the wrong record first');
    if (s.accountSub && d.accountSub && s.accountSub !== d.accountSub) throw conflict('MERGE_ACCOUNT_CONFLICT', 'Both records are linked to different accounts; resolve the account claim first');
    return [s, d] as const;
  }

  /**
   * Non-destructive: the source stays as a tombstone, mappings are re-pointed (their original id is kept) and structural links move.
   * Affiliations and privileges do NOT move: those on the merged record stop counting and the facility grants them again to the survivor.
   */
  private async executeMerge(tx: Tx, p: IdentityProposal) {
    if (!mergeEnabled()) throw forbidden('FEATURE_DISABLED', 'Identity merges are not enabled on this deployment');
    const t = p.entityType as EntityType;
    const { sourceId, targetId, versions } = p.payload as { sourceId: string; targetId: string; versions: string[] };
    await this.lock(tx, t, [sourceId, targetId]);
    const [s, d] = await this.assertMergeable(tx, t, sourceId, targetId);
    if (s.updatedAt.toISOString() !== versions[0] || d.updatedAt.toISOString() !== versions[1]) throw conflict('PROPOSAL_STALE', 'A record changed since this was proposed; propose it again');

    const changes: MergeChanges = { previousStatus: s.status, mappingIds: [], facilityIds: [], branchIds: [], accountSubMoved: null };
    changes.mappingIds = (await tx.identityMapping.findMany({ where: { entityType: t, canonicalId: sourceId }, select: { id: true } })).map((m) => m.id);
    await tx.identityMapping.updateMany({ where: { id: { in: changes.mappingIds } }, data: { canonicalId: targetId } });
    if (t === 'ORGANIZATION') {
      changes.facilityIds = (await this.providerAccess.registryFacility(tx).findMany({ where: { organizationId: sourceId }, select: { id: true } })).map((r) => r.id);
      changes.branchIds = (await this.providerAccess.registryBranch(tx).findMany({ where: { organizationId: sourceId }, select: { id: true } })).map((r) => r.id);
      await this.providerAccess.registryFacility(tx).updateMany({ where: { id: { in: changes.facilityIds } }, data: { organizationId: targetId } });
      await this.providerAccess.registryBranch(tx).updateMany({ where: { id: { in: changes.branchIds } }, data: { organizationId: targetId } });
    }
    if (t === 'FACILITY') {
      changes.branchIds = (await this.providerAccess.registryBranch(tx).findMany({ where: { facilityId: sourceId }, select: { id: true } })).map((r) => r.id);
      await this.providerAccess.registryBranch(tx).updateMany({ where: { id: { in: changes.branchIds } }, data: { facilityId: targetId } });
    }
    const sub = typeof s.accountSub === 'string' && !d.accountSub ? s.accountSub : null;
    await table(tx, t).update({ where: { id: sourceId }, data: { status: 'MERGED', mergedIntoId: targetId, ...(sub ? { accountSub: null } : {}) } });
    if (sub) { changes.accountSubMoved = sub; await table(tx, t).update({ where: { id: targetId }, data: { accountSub: sub } }); }

    const merge = await tx.identityMergeRecord.create({ data: { entityType: t, sourceId, targetId, changes: changes as unknown as Prisma.InputJsonValue, proposalId: p.id } });
    const [aId, bId] = [sourceId, targetId].sort();
    await tx.identityDuplicateCandidate.updateMany({ where: { entityType: t, aId, bId }, data: { status: 'MERGED', decidedBy: p.proposedBy, decidedAt: new Date() } });
    await record(tx, { sub: p.proposedBy, roles: [] }, 'merged', t, sourceId, { into: targetId, mergeRecordId: merge.id }, 'IdentityMerged');
    return { mergeRecordId: merge.id, moved: { mappings: changes.mappingIds.length, facilities: changes.facilityIds.length, branches: changes.branchIds.length } };
  }

  /** Restores exactly what the merge moved. Anything added to the survivor afterwards stays with it and is reported for review. */
  private async assertUndisputed(db: Db, t: string, ids: string[]) {
    if (await db.identityDispute.count({ where: { entityType: t, entityId: { in: ids }, status: 'OPEN' } })) throw conflict('IDENTITY_DISPUTE_OPEN', 'Resolve the open dispute before unmerging');
  }

  private async executeUnmerge(tx: Tx, p: IdentityProposal) {
    const t = p.entityType as EntityType;
    const { mergeRecordId, sourceId, targetId } = p.payload as { mergeRecordId: string; sourceId: string; targetId: string };
    await this.lock(tx, t, [sourceId, targetId]);
    await this.assertUndisputed(tx, p.entityType, [sourceId, targetId]);
    const m = await tx.identityMergeRecord.findUniqueOrThrow({ where: { id: mergeRecordId } });
    if (m.undoneAt) throw conflict('MERGE_ALREADY_UNDONE', 'This merge was already undone');
    const target = await load(tx, t, targetId);
    if (target.mergedIntoId) throw conflict('UNMERGE_ORDER', 'The surviving record was merged again; undo that merge first');
    const c = m.changes as unknown as MergeChanges;
    await tx.identityMapping.updateMany({ where: { id: { in: c.mappingIds }, canonicalId: targetId }, data: { canonicalId: sourceId } });
    if (t === 'ORGANIZATION') {
      await this.providerAccess.registryFacility(tx).updateMany({ where: { id: { in: c.facilityIds }, organizationId: targetId }, data: { organizationId: sourceId } });
      await this.providerAccess.registryBranch(tx).updateMany({ where: { id: { in: c.branchIds }, organizationId: targetId }, data: { organizationId: sourceId } });
    }
    if (t === 'FACILITY') await this.providerAccess.registryBranch(tx).updateMany({ where: { id: { in: c.branchIds }, facilityId: targetId }, data: { facilityId: sourceId } });
    const giveBack = c.accountSubMoved && target.accountSub === c.accountSubMoved;
    if (giveBack) await table(tx, t).update({ where: { id: targetId }, data: { accountSub: null } });
    await table(tx, t).update({ where: { id: sourceId }, data: { status: c.previousStatus, mergedIntoId: null, ...(giveBack ? { accountSub: c.accountSubMoved } : {}) } });
    await tx.identityMergeRecord.update({ where: { id: mergeRecordId }, data: { undoneAt: new Date(), undoneBy: p.proposedBy } });
    const [aId, bId] = [sourceId, targetId].sort();
    await tx.identityDuplicateCandidate.updateMany({ where: { entityType: t, aId, bId }, data: { status: 'OPEN', decidedBy: null, decidedAt: null } });
    const addedSince = await tx.identityMapping.findMany({ where: { entityType: t, canonicalId: targetId, createdAt: { gt: m.createdAt } }, select: { id: true } });
    await record(tx, { sub: p.proposedBy, roles: [] }, 'unmerged', t, sourceId, { from: targetId }, 'IdentityUnmerged');
    return { restored: sourceId, mappingsToReview: addedSince.map((r) => r.id) };
  }

  private async executeCorrection(tx: Tx, p: IdentityProposal) {
    const t = p.entityType as EntityType;
    const { id, changes, versions } = p.payload as { id: string; changes: Record<string, unknown>; versions: string[] };
    await this.lock(tx, t, [id]);
    const row = await load(tx, t, id);
    if (row.updatedAt.toISOString() !== versions[0] || row.status === 'MERGED') throw conflict('PROPOSAL_STALE', 'The record changed since this was proposed; propose it again');
    for (const [field, kind] of [['organizationId', 'ORGANIZATION'], ['facilityId', 'FACILITY']] as const) {
      const ref = changes[field];
      if (typeof ref === 'string' && (await load(tx, kind, ref)).status === 'MERGED') throw conflict('REGISTRY_RECORD_MERGED', 'Point at the surviving record');
    }
    const data = { ...changes };
    for (const k of ['licenceValidTo', 'effectiveFrom']) if (typeof data[k] === 'string') data[k] = new Date(data[k] as string);
    // A legal name change keeps the identity and remembers the earlier name.
    if (t === 'ORGANIZATION' && (changes.legalName || changes.legalNameAr)) {
      await tx.masterOrganizationName.create({ data: { organizationId: id, legalName: String(row.legalName), legalNameAr: String(row.legalNameAr), proposalId: p.id } });
    }
    try {
      await table(tx, t).update({ where: { id }, data });
    } catch (e) {
      if ((e as { code?: string }).code === 'P2002') throw conflict('IDENTIFIER_IN_USE', 'Another record already holds that identifier');
      throw e;
    }
    // Previous values are kept as the identity lineage of the record.
    const previous = Object.fromEntries(Object.keys(changes).map((k) => [k, row[k] ?? null]));
    await record(tx, { sub: p.proposedBy, roles: [] }, 'corrected', t, id, { previous, proposalId: p.id }, 'IdentityCorrected');
    return { corrected: id, previous };
  }
}
