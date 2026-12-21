import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import {
  assessAssuranceNow,
  EmpiInvariantError,
  EmpiRegistry,
  meetsOperationAssurance,
  type AssuranceAssessment,
  type AssuranceEvidenceKind,
  type AssuranceEvidenceRecord,
} from '@kiorly/patient-identity';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../common/errors';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService, type Tx } from '../prisma/prisma.service';
import { PrismaEmpiPersistence, retrying } from './prisma-empi-persistence';

/** Evidence validity is server policy: a caller may shorten it, never extend it. */
export const EVIDENCE_MAX_VALIDITY_DAYS = 365;

export const EVIDENCE_KINDS: readonly AssuranceEvidenceKind[] = ['self_reported', 'contact_otp', 'account_authenticated', 'document_captured', 'document_examined', 'document_authenticated', 'holder_verified_in_person', 'authoritative_electronic', 'fraud_controls_passed'];
/** Kinds that can raise an identity to IA3/IA4: each needs a reference to the verification record behind it. */
const REFERENCED_KINDS = new Set<AssuranceEvidenceKind>(['document_examined', 'document_authenticated', 'holder_verified_in_person', 'authoritative_electronic', 'fraud_controls_passed']);
const SOURCE_REF = /^[A-Za-z0-9][A-Za-z0-9_.:-]{2,63}$/;
/** Invariants that mean the identities changed since the proposal was made, so it can never be applied. Any other failure leaves it PROPOSED. */
const STALE_PROPOSAL = new Set(['MERGE_SOURCE_INACTIVE', 'MERGE_SURVIVOR_INACTIVE', 'MERGE_NOT_UNDOABLE']);

/** One open transaction and the identity store and registry bound to it. */
export interface Unit { tx: Tx; store: PrismaEmpiPersistence; registry: EmpiRegistry }
export interface SourceInput { sourceRef: string; ownerRef: string; allowedKinds: string[]; allowedMethods: string[]; holderBindingAllowed?: boolean }

interface EvidenceRow {
  evidenceId: string; kupid: string; kind: AssuranceEvidenceKind; sourceRef: string; method: string; verifierSub: string;
  holderBound: boolean; verifiedAt: string; validUntil: string | null; revokedAt: string | null;
}
interface ProposalRow {
  proposalId: string; kind: 'MERGE' | 'UNMERGE'; targetMergeId: string | null; sourceKupid: string; survivorKupid: string;
  makerSub: string; reason: string; status: string; checkerSub: string | null; mergeId: string | null; createdAt: string;
}

const nonBlank = (v: unknown): v is string => typeof v === 'string' && v.trim().length > 0;

/** Maps library invariant codes to HTTP errors without leaking whether another provider holds a record. */
export function toHttp(e: unknown): never {
  if (e instanceof EmpiInvariantError) {
    if (/NOT_FOUND|MISSING/.test(e.code)) throw notFound(e.code, e.message);
    if (/CONFLICT|ALREADY|NOT_ACTIVE|INACTIVE|SUSPENDED|NOT_UNDOABLE/.test(e.code)) throw conflict(e.code, e.message);
    throw unprocessable(e.code, e.message);
  }
  throw e;
}

/**
 * Operational EMPI service (V4.2 items 4-5, V4.3 12-14). The actor is always the authenticated subject, time is always the server clock, and the
 * assurance level is always derived from stored evidence. Linking never grants clinical access.
 *
 * Every state change runs in ONE database transaction: the identity writes, the audit rows and the outbox row commit or roll back together.
 */
@Injectable()
export class EmpiService {
  private readonly store: PrismaEmpiPersistence;
  /** Overridable in tests only. */
  clock: () => string = () => new Date().toISOString();

  constructor(private readonly db: PrismaService) {
    this.store = new PrismaEmpiPersistence(db as never);
  }

  /**
   * Runs `fn` in one transaction holding advisory locks for `keys` (identities), taken in sorted order so two callers cannot deadlock on them.
   * The locks only serialise; atomicity comes from `fn` using nothing but the unit it is given. Deadlocks and serialisation failures retry the whole unit.
   */
  atomic<T>(keys: string[], fn: (u: Unit) => Promise<T>): Promise<T> {
    return retrying(() => this.db.$transaction(async (tx) => {
      for (const k of [...new Set(keys)].sort()) await tx.$executeRaw(Prisma.sql`SELECT pg_advisory_xact_lock(hashtext(${'empi:' + k}))`);
      const store = PrismaEmpiPersistence.within(tx);
      return fn({ tx, store, registry: new EmpiRegistry(store) });
    }, { timeout: 15_000, maxWait: 10_000 }), 3);
  }

  audit(u: Unit, action: string, actor: string, kupid: string | undefined, refId: string, reason?: string) {
    return u.store.appendAudit({ at: this.clock(), action, kupid, refId, operatorRef: actor, reason } as never);
  }

  createMaster(actor: string) {
    return this.atomic([], async (u) => {
      const m = await u.registry.createMaster(this.clock());
      await this.audit(u, 'MASTER_CREATED', actor, m.kupid, m.kupid);
      return m;
    });
  }

  private async requireMaster(kupid: string, store = this.store) {
    const m = await store.getMaster(kupid);
    if (!m) throw notFound('MASTER_NOT_FOUND', 'identity not found');
    return m;
  }

  async assess(kupid: string): Promise<AssuranceAssessment> {
    await this.requireMaster(kupid);
    return this.assessWith(this.db, kupid);
  }

  /**
   * V4.3 section 75: true when this person's master identity is suspended, or they had verification evidence that no longer carries IA3 (revoked or
   * expired). A person with no master identity, or who was never verified, is not "downgraded".
   */
  async identityDowngraded(db: Tx | PrismaService, subjectSub: string): Promise<boolean> {
    const [who] = await db.$queryRaw<{ kupid: string; status: string }[]>(Prisma.sql`SELECT m."kupid", m."status" FROM "EmpiSubject" s JOIN "EmpiMaster" m ON m."kupid" = s."kupid" WHERE s."subjectSub" = ${subjectSub} AND s."dependantId" IS NULL`);
    if (!who) return false;
    if (who.status === 'SUSPENDED') return true;
    const [had] = await db.$queryRaw<{ n: number }[]>(Prisma.sql`SELECT count(*)::int AS n FROM "EmpiEvidence" WHERE "kupid" = ${who.kupid}`);
    if (!had?.n) return false;
    return !meetsOperationAssurance((await this.assessWith(db, who.kupid)).level, 'surgical_coordination');
  }

  async assessWith(db: Tx | PrismaService, kupid: string): Promise<AssuranceAssessment> {
    const rows = await db.$queryRaw<EvidenceRow[]>(Prisma.sql`SELECT e.* FROM "EmpiEvidence" e JOIN "EmpiVerifierSource" s ON s."sourceRef" = e."sourceRef" AND s."status" = 'ACTIVE' WHERE e."kupid" = ${kupid}`);
    const records: AssuranceEvidenceRecord[] = rows.map((r) => ({
      kind: r.kind, verifiedAt: r.verifiedAt, validUntil: r.validUntil ?? undefined, revoked: r.revokedAt !== null,
      source: r.sourceRef, holderBound: r.holderBound, subjectRef: r.kupid,
    }));
    return assessAssuranceNow({ evidence: [], evidenceRecords: records, expectedSubjectRef: kupid }, () => new Date(this.clock()));
  }

  async recordEvidence(actor: string, kupid: string, input: { sourceRef: string; kind: AssuranceEvidenceKind; method: string; evidenceRef?: string; holderBound?: boolean; validDays?: number }) {
    if (!nonBlank(input.method) || !nonBlank(input.sourceRef)) throw badRequest('EVIDENCE_INCOMPLETE', 'source and method are required');
    const days = input.validDays ?? EVIDENCE_MAX_VALIDITY_DAYS;
    if (!Number.isInteger(days) || days < 1 || days > EVIDENCE_MAX_VALIDITY_DAYS) throw badRequest('EVIDENCE_VALIDITY_INVALID', 'validDays out of range');
    const ref = nonBlank(input.evidenceRef) ? input.evidenceRef.trim() : null;
    if (!ref && REFERENCED_KINDS.has(input.kind)) throw badRequest('EVIDENCE_REF_REQUIRED', 'this kind of evidence needs the reference of its verification record');
    await this.requireMaster(kupid);
    // The reference is locked too: the same verification record must not attest two identities, even when recorded at the same moment.
    return this.atomic(ref ? [kupid, `ref:${input.sourceRef}:${ref}`] : [kupid], async (u) => {
      const [src] = await u.tx.$queryRaw<{ allowedKinds: string[]; allowedMethods: string[]; holderBindingAllowed: boolean; status: string }[]>(
        Prisma.sql`SELECT "allowedKinds","allowedMethods","holderBindingAllowed","status" FROM "EmpiVerifierSource" WHERE "sourceRef" = ${input.sourceRef} FOR SHARE`);
      if (!src || src.status !== 'ACTIVE') throw forbidden('EVIDENCE_SOURCE_UNREGISTERED', 'verification source is not registered');
      if (!src.allowedKinds.includes(input.kind)) throw forbidden('EVIDENCE_KIND_NOT_ALLOWED', 'this source cannot attest that kind of evidence');
      if (!src.allowedMethods.includes(input.method)) throw forbidden('EVIDENCE_METHOD_NOT_ALLOWED', 'this source is not approved for that verification method');
      if (input.holderBound === true && !src.holderBindingAllowed) throw forbidden('EVIDENCE_HOLDER_BINDING_NOT_ALLOWED', 'this source cannot attest holder binding');
      if (ref) {
        const [other] = await u.tx.$queryRaw<{ evidenceId: string }[]>(Prisma.sql`SELECT "evidenceId" FROM "EmpiEvidence" WHERE "sourceRef"=${input.sourceRef} AND "evidenceRef"=${ref} AND "kupid"<>${kupid} AND "revokedAt" IS NULL LIMIT 1`);
        if (other) throw conflict('EVIDENCE_REF_CONFLICT', 'that verification record already attests a different identity');
      }
      const now = this.clock();
      const until = new Date(Date.parse(now) + days * 86_400_000).toISOString();
      const evidenceId = `evd_${randomUUID()}`;
      await u.tx.$executeRaw(Prisma.sql`INSERT INTO "EmpiEvidence" ("evidenceId","kupid","kind","sourceRef","method","evidenceRef","verifierSub","holderBound","verifiedAt","validUntil")
        VALUES (${evidenceId},${kupid},${input.kind},${input.sourceRef},${input.method},${ref},${actor},${input.holderBound === true},${now},${until})`);
      await this.audit(u, 'EVIDENCE_RECORDED', actor, kupid, evidenceId);
      return { evidenceId, assessment: await this.assessWith(u.tx, kupid) };
    });
  }

  /** Revocation downgrades immediately; document bindings that need IA3 are revoked when the level drops below it. */
  async revokeEvidence(actor: string, evidenceId: string, reason: string) {
    if (!nonBlank(reason)) throw badRequest('REASON_REQUIRED', 'a reason is required');
    const [row] = await this.db.$queryRaw<EvidenceRow[]>(Prisma.sql`SELECT * FROM "EmpiEvidence" WHERE "evidenceId" = ${evidenceId}`);
    if (!row) throw notFound('EVIDENCE_NOT_FOUND', 'evidence not found');
    return this.atomic([row.kupid], async (u) => {
      const n = await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiEvidence" SET "revokedAt"=${this.clock()},"revokedBy"=${actor},"revokeReason"=${reason} WHERE "evidenceId"=${evidenceId} AND "revokedAt" IS NULL`);
      if (n !== 1) throw conflict('EVIDENCE_ALREADY_REVOKED', 'evidence is already revoked');
      await this.audit(u, 'EVIDENCE_REVOKED', actor, row.kupid, evidenceId, reason);
      return { assessment: (await this.downgrade(u, actor, row.kupid, reason)).assessment };
    });
  }

  private async downgrade(u: Unit, actor: string, kupid: string, reason: string) {
    const assessment = await this.assessWith(u.tx, kupid);
    let revokedBindings = 0;
    if (assessment.level !== 'IA3' && assessment.level !== 'IA4') {
      const docs = await u.tx.$queryRaw<{ documentId: string }[]>(Prisma.sql`SELECT "documentId" FROM "EmpiDocumentBinding" WHERE "kupid"=${kupid} AND "revokedAt" IS NULL`);
      for (const d of docs) await u.registry.revokeDocumentBinding(d.documentId, this.clock(), { operatorRef: actor, reason: `assurance downgraded: ${reason}` }).catch(toHttp);
      revokedBindings = docs.length;
    }
    return { assessment, revokedBindings };
  }

  // ---- Verification sources: registered by one person, approved by another, disabled immediately ----

  listSources() {
    return this.db.$queryRaw<Record<string, unknown>[]>(Prisma.sql`SELECT * FROM "EmpiVerifierSource" ORDER BY "createdAt" DESC LIMIT 200`);
  }

  async registerSource(actor: string, input: SourceInput) {
    if (!SOURCE_REF.test(input.sourceRef)) throw badRequest('SOURCE_REF_INVALID', 'sourceRef must be 3-64 letters, digits or _.:-');
    if (!nonBlank(input.ownerRef)) throw badRequest('SOURCE_OWNER_REQUIRED', 'the organisation or team that owns the source is required');
    const kinds = [...new Set(input.allowedKinds)];
    if (!kinds.length || !kinds.every((k) => EVIDENCE_KINDS.includes(k as AssuranceEvidenceKind))) throw badRequest('SOURCE_KINDS_INVALID', 'allowedKinds must be known evidence kinds');
    const methods = [...new Set(input.allowedMethods.filter(nonBlank).map((m) => m.trim()))];
    if (!methods.length || methods.length > 20 || methods.some((m) => m.length > 100)) throw badRequest('SOURCE_METHODS_INVALID', 'allowedMethods must name 1-20 verification methods');
    return this.atomic([`source:${input.sourceRef}`], async (u) => {
      const n = await u.tx.$executeRaw(Prisma.sql`INSERT INTO "EmpiVerifierSource" ("sourceRef","allowedKinds","status","createdAt","ownerRef","allowedMethods","holderBindingAllowed","createdBy")
        VALUES (${input.sourceRef},${kinds},'PENDING',${this.clock()},${input.ownerRef.trim()},${methods},${input.holderBindingAllowed === true},${actor}) ON CONFLICT ("sourceRef") DO NOTHING`);
      if (n !== 1) throw conflict('SOURCE_ALREADY_EXISTS', 'a source with this reference already exists');
      await this.audit(u, 'SOURCE_REGISTERED', actor, undefined, input.sourceRef);
      return { sourceRef: input.sourceRef, status: 'PENDING' };
    });
  }

  approveSource(actor: string, sourceRef: string) {
    return this.atomic([`source:${sourceRef}`], async (u) => {
      const [src] = await u.tx.$queryRaw<{ status: string; createdBy: string | null }[]>(Prisma.sql`SELECT "status","createdBy" FROM "EmpiVerifierSource" WHERE "sourceRef"=${sourceRef} FOR UPDATE`);
      if (!src) throw notFound('SOURCE_NOT_FOUND', 'verification source not found');
      if (src.createdBy === actor) throw forbidden('MAKER_CHECKER_REQUIRED', 'the person who registered a source cannot approve it');
      if (src.status !== 'PENDING') throw conflict('SOURCE_NOT_PENDING', 'only a pending source can be approved');
      await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiVerifierSource" SET "status"='ACTIVE',"approvedBy"=${actor},"approvedAt"=${this.clock()} WHERE "sourceRef"=${sourceRef}`);
      await this.audit(u, 'SOURCE_APPROVED', actor, undefined, sourceRef);
      return { sourceRef, status: 'ACTIVE' };
    });
  }

  /**
   * Disabling commits first, so the source stops counting at once; then each identity it attested is re-assessed in its own transaction.
   * Calling it again on a disabled source repeats the re-assessment, which is how an interrupted run is recovered.
   */
  async disableSource(actor: string, sourceRef: string, reason: string) {
    if (!nonBlank(reason)) throw badRequest('REASON_REQUIRED', 'a reason is required');
    await this.atomic([`source:${sourceRef}`], async (u) => {
      const [src] = await u.tx.$queryRaw<{ status: string }[]>(Prisma.sql`SELECT "status" FROM "EmpiVerifierSource" WHERE "sourceRef"=${sourceRef} FOR UPDATE`);
      if (!src) throw notFound('SOURCE_NOT_FOUND', 'verification source not found');
      if (src.status === 'DISABLED') return;
      await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiVerifierSource" SET "status"='DISABLED',"disabledBy"=${actor},"disabledAt"=${this.clock()},"disableReason"=${reason} WHERE "sourceRef"=${sourceRef}`);
      await this.audit(u, 'SOURCE_DISABLED', actor, undefined, sourceRef, reason);
    });
    const ids = await this.db.$queryRaw<{ kupid: string }[]>(Prisma.sql`SELECT DISTINCT "kupid" FROM "EmpiEvidence" WHERE "sourceRef"=${sourceRef} ORDER BY "kupid"`);
    let revokedBindings = 0;
    for (const { kupid } of ids) revokedBindings += (await this.atomic([kupid], (u) => this.downgrade(u, actor, kupid, `source disabled: ${reason}`))).revokedBindings;
    return { sourceRef, status: 'DISABLED', reassessedIdentities: ids.length, revokedBindings };
  }

  // ---- Mappings and documents ----

  async linkLocal(actor: string, input: { kupid: string; orgRef: string; localPatientRef: string }) {
    if (!nonBlank(input.orgRef) || !nonBlank(input.localPatientRef)) throw badRequest('LINK_REFS_REQUIRED', 'orgRef and localPatientRef are required');
    return this.atomic([input.kupid], async (u) => {
      const { level } = await this.assessWith(u.tx, (await this.requireMaster(input.kupid, u.store)).kupid);
      const m = await u.registry.linkLocal({
        kupid: input.kupid, orgRef: input.orgRef, localPatientRef: input.localPatientRef, mappingId: `map_${randomUUID()}`, at: this.clock(),
        auth: { matchOutcome: 'VERIFIED_EXISTING', assurance: level, linkingAuthorized: true, centralMatchingPermitted: true },
      }).catch(toHttp);
      await this.audit(u, 'MAPPING_LINKED', actor, input.kupid, m.mappingId);
      return m;
    });
  }

  async unlink(actor: string, mappingId: string, reason: string) {
    const known = await this.store.getMapping(mappingId);
    return this.atomic(known ? [known.kupid] : [], async (u) => {
      await u.registry.unlinkLocal({ mappingId, at: this.clock(), operatorRef: actor, reason }).catch(toHttp);
      return { mappingId, status: 'REVOKED' };
    });
  }

  resolve(actor: string, orgRef: string, localPatientRef: string) {
    return this.atomic([], async (u) => {
      const m = await u.store.getActiveMapping(orgRef, localPatientRef);
      if (!m) throw notFound('MAPPING_NOT_FOUND', 'no active mapping');
      const survivorKupid = await u.registry.resolveSurvivor(m.kupid).catch(toHttp);
      await this.audit(u, 'MAPPING_RESOLVED', actor, survivorKupid, m.mappingId);
      return { kupid: survivorKupid, mappingId: m.mappingId };
    });
  }

  async bindDocument(actor: string, kupid: string, input: { namespace: string; documentType: string; valueBlindIndex: string }) {
    return this.atomic([kupid], async (u) => {
      const assessment = await this.assessWith(u.tx, (await this.requireMaster(kupid, u.store)).kupid);
      const d = await u.registry.bindAuthoritativeDocument(
        { documentId: `doc_${randomUUID()}`, kupid, namespace: input.namespace, documentType: input.documentType, valueBlindIndex: input.valueBlindIndex, issuingCountry: input.namespace.split(':')[0] } as never,
        assessment, this.clock(),
      ).catch(toHttp);
      await this.audit(u, 'DOCUMENT_BOUND', actor, kupid, d.documentId);
      return { documentId: d.documentId };
    });
  }

  // ---- Identity Resolution Center: maker proposes, a different checker decides ----

  async propose(actor: string, input: { kind: 'MERGE' | 'UNMERGE'; sourceKupid?: string; survivorKupid?: string; mergeId?: string; reason: string }) {
    if (!nonBlank(input.reason)) throw badRequest('REASON_REQUIRED', 'a reason is required');
    let source = input.sourceKupid ?? '';
    let survivor = input.survivorKupid ?? '';
    if (input.kind === 'UNMERGE') {
      const l = await this.store.getLineage(input.mergeId ?? '');
      if (!l || (l as { undoneAt?: string }).undoneAt) throw conflict('MERGE_NOT_UNDOABLE', 'merge cannot be undone');
      source = l.sourceKupid; survivor = l.survivorKupid;
    } else {
      if (source === survivor) throw unprocessable('MERGE_SAME', 'cannot merge identity into itself');
      const [a, b] = [await this.requireMaster(source), await this.requireMaster(survivor)];
      if (a.status !== 'ACTIVE' || b.status !== 'ACTIVE') throw conflict('MASTER_NOT_ACTIVE', 'both identities must be active');
    }
    const proposalId = `prp_${randomUUID()}`;
    return this.atomic([source, survivor], async (u) => {
      try {
        await u.tx.$executeRaw(Prisma.sql`INSERT INTO "EmpiMergeProposal" ("proposalId","kind","targetMergeId","sourceKupid","survivorKupid","makerSub","reason","createdAt")
          VALUES (${proposalId},${input.kind},${input.kind === 'UNMERGE' ? input.mergeId! : null},${source},${survivor},${actor},${input.reason},${this.clock()})`);
      } catch (e) {
        if (/unique|duplicate key/i.test(String((e as Error).message))) throw conflict('PROPOSAL_ALREADY_OPEN', 'an open proposal already exists for this identity');
        throw e;
      }
      await this.audit(u, 'PROPOSAL_CREATED', actor, source, proposalId, input.reason);
      return { proposalId };
    });
  }

  async listProposals(status = 'PROPOSED') {
    return this.db.$queryRaw<ProposalRow[]>(Prisma.sql`SELECT * FROM "EmpiMergeProposal" WHERE "status"=${status} ORDER BY "createdAt" LIMIT 100`);
  }

  /** Conditional on PROPOSED, so of two checkers only one decides. */
  private async claim(u: Unit, proposalId: string, status: string, actor: string) {
    const n = await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiMergeProposal" SET "status"=${status},"checkerSub"=${actor},"decidedAt"=${this.clock()} WHERE "proposalId"=${proposalId} AND "status"='PROPOSED'`);
    if (n !== 1) throw conflict('PROPOSAL_ALREADY_DECIDED', 'proposal was already decided');
  }

  /**
   * Approval, merge or unmerge, lineage, audit and outbox are one transaction: APPROVED is only ever visible together with its effect, and a
   * failure at any step leaves the proposal PROPOSED to be decided again.
   */
  async decide(actor: string, proposalId: string, decision: 'APPROVE' | 'REJECT') {
    const [p] = await this.db.$queryRaw<ProposalRow[]>(Prisma.sql`SELECT * FROM "EmpiMergeProposal" WHERE "proposalId"=${proposalId}`);
    if (!p) throw notFound('PROPOSAL_NOT_FOUND', 'proposal not found');
    if (p.makerSub === actor) throw forbidden('MAKER_CHECKER_REQUIRED', 'the proposer cannot decide their own proposal');
    const ids = [p.sourceKupid, p.survivorKupid];
    if (decision === 'REJECT') {
      return this.atomic(ids, async (u) => {
        await this.claim(u, proposalId, 'REJECTED', actor);
        await this.audit(u, 'PROPOSAL_REJECTED', actor, p.sourceKupid, proposalId);
        return { status: 'REJECTED' as const, mergeId: undefined };
      });
    }
    const approval = { operatorRef: p.makerSub, approverRef: actor, reason: p.reason };
    try {
      return await this.atomic(ids, async (u) => {
        await this.claim(u, proposalId, 'APPROVED', actor);
        let mergeId = p.targetMergeId!;
        if (p.kind === 'MERGE') mergeId = await u.registry.mergeMasters(p.sourceKupid, p.survivorKupid, this.clock(), approval);
        else await u.registry.unmergeMasters(mergeId, this.clock(), approval);
        await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiMergeProposal" SET "mergeId"=${mergeId} WHERE "proposalId"=${proposalId}`);
        await this.audit(u, 'PROPOSAL_APPROVED', actor, p.sourceKupid, proposalId);
        await u.tx.outboxEvent.create({ data: {
          type: p.kind === 'MERGE' ? 'EmpiMergeApplied' : 'EmpiMergeUndone', aggregateType: 'EmpiIdentity', aggregateId: p.sourceKupid, target: 'INTERNAL',
          payload: { proposalId, mergeId, sourceKupid: p.sourceKupid, survivorKupid: p.survivorKupid }, dedupeKey: `empi:${proposalId}`,
        } });
        return { status: 'APPROVED' as const, mergeId };
      });
    } catch (e) {
      if (e instanceof EmpiInvariantError && STALE_PROPOSAL.has(e.code)) {
        await this.atomic(ids, async (u) => {
          await this.claim(u, proposalId, 'SUPERSEDED', actor);
          await this.audit(u, 'PROPOSAL_SUPERSEDED', actor, p.sourceKupid, proposalId, e.code);
        });
      }
      return toHttp(e);
    }
  }
}
