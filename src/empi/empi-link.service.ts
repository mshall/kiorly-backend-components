import { randomUUID } from 'node:crypto';
import { Injectable, OnModuleInit } from '@nestjs/common';
import { ApiError, badRequest, conflict, forbidden, notFound } from '../common/errors';
import { guardianMayShare, kiorlyPatientRef, type PassportPartnerAuth } from '../passport/passport-public';
import { PatientService } from '../patient/patient-public';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';
import { EmpiService, toHttp, type Unit } from './empi.service';

/** How long after redeeming a patient's token a provider may still ask to link its record. */
export const LINK_AFTER_REDEEM_MS = 15 * 60_000;
export const LINK_REQUEST_TTL_MS = 10 * 60_000;
const LOCAL_REF = /^[A-Za-z0-9_.:-]{1,100}$/;

interface Subject { subjectKey: string; subjectSub: string; dependantId: string | null; kupid: string }
interface LinkRequest { requestId: string; jti: string; subjectSub: string; dependantId: string | null; orgRef: string; product: string; providerOrgId: string; localPatientRef: string; status: string; mappingId: string | null; createdAt: string; expiresAt: string }
interface MappingRow { mappingId: string; kupid: string; orgRef: string; localPatientRef: string; status: string; linkedAt: string; assuranceAtLink: string; revokedAt: string | null }

const subjectKey = (sub: string, dependantId?: string | null) => (dependantId ? `${sub}#${dependantId}` : sub);
const orgOf = (a: PassportPartnerAuth) => `${a.product}:${a.orgRef}`;

/**
 * Provider-facing and patient-facing record linking (V4.3 items 15-16), on top of the Health Passport.
 *
 *  1. The patient shows a short-lived single-use passport token; the provider redeems it (existing flow: signed provider, patient grant).
 *  2. The same provider asks to link its own record to that redemption. Nothing is linked: this only creates a request.
 *  3. The patient (or a current guardian) confirms it in their own signed-in account. Only then is the mapping written, and only for an IA3+ identity.
 *
 * A forwarded screenshot therefore links nothing. A provider only ever sees its own mappings and a per-provider pseudonym, never the master id,
 * and no route searches people by name, phone or birth date. A link never grants clinical access.
 */
@Injectable()
export class EmpiLinkService implements OnModuleInit {
  constructor(private readonly db: PrismaService, private readonly empi: EmpiService, private readonly patients: PatientService) {}

  onModuleInit() {
    this.patients.registerAnonymizer('empi', (sub) => this.forget(sub));
  }

  // ---- provider ----

  async requestLink(a: PassportPartnerAuth, i: { jti: string; localPatientRef: string }) {
    if (!LOCAL_REF.test(i.localPatientRef)) throw badRequest('LOCAL_REF_INVALID', 'localPatientRef must be 1-100 letters, digits or _.:-');
    const now = new Date();
    const token = await this.db.passportTokenIssue.findUnique({ where: { jti: i.jti } });
    if (!token?.redeemedAt || token.redeemedByOrgId !== a.orgRef || token.revokedAt || now.getTime() - token.redeemedAt.getTime() > LINK_AFTER_REDEEM_MS) {
      throw notFound('LINK_TOKEN_NOT_USABLE', 'No recent redemption of that token by this provider');
    }
    const requestId = `lnk_${randomUUID()}`;
    const expiresAt = new Date(now.getTime() + LINK_REQUEST_TTL_MS).toISOString();
    // jti is unique: one redemption supports one link request, whatever races.
    await this.db.$executeRaw(Prisma.sql`INSERT INTO "EmpiLinkRequest" ("requestId","jti","subjectSub","dependantId","orgRef","product","providerOrgId","localPatientRef","createdAt","expiresAt")
      VALUES (${requestId},${i.jti},${token.subjectSub},${token.dependantId},${orgOf(a)},${a.product},${a.orgRef},${i.localPatientRef},${now.toISOString()},${expiresAt}) ON CONFLICT ("jti") DO NOTHING`);
    const [r] = await this.db.$queryRaw<LinkRequest[]>(Prisma.sql`SELECT * FROM "EmpiLinkRequest" WHERE "jti"=${i.jti}`);
    if (!r || r.orgRef !== orgOf(a) || r.localPatientRef !== i.localPatientRef) throw conflict('LINK_TOKEN_ALREADY_USED', 'That redemption already has a link request for another record');
    return this.view(r);
  }

  private view(r: LinkRequest) {
    const expired = r.status === 'PENDING' && r.expiresAt <= new Date().toISOString();
    return { requestId: r.requestId, status: expired ? 'EXPIRED' : r.status, localPatientRef: r.localPatientRef, expiresAt: r.expiresAt };
  }

  async providerRequest(a: PassportPartnerAuth, requestId: string) {
    const [r] = await this.db.$queryRaw<LinkRequest[]>(Prisma.sql`SELECT * FROM "EmpiLinkRequest" WHERE "requestId"=${requestId} AND "orgRef"=${orgOf(a)}`);
    if (!r) throw notFound('LINK_REQUEST_NOT_FOUND', 'link request not found');
    return this.view(r);
  }

  private async providerMapping(a: PassportPartnerAuth, localPatientRef: string): Promise<MappingRow> {
    const [m] = await this.db.$queryRaw<MappingRow[]>(Prisma.sql`SELECT * FROM "EmpiMapping" WHERE "orgRef"=${orgOf(a)} AND "localPatientRef"=${localPatientRef} ORDER BY ("status"='REVOKED'), "linkedAt" DESC LIMIT 1`);
    if (!m) throw notFound('MAPPING_NOT_FOUND', 'no mapping for that record');
    return m;
  }

  private async scopedRef(a: PassportPartnerAuth, kupid: string) {
    const [s] = await this.db.$queryRaw<Subject[]>(Prisma.sql`SELECT * FROM "EmpiSubject" WHERE "kupid"=${kupid}`);
    return s ? kiorlyPatientRef(s.subjectSub, s.dependantId, a.orgRef, a.product) : null;
  }

  async resolve(a: PassportPartnerAuth, localPatientRef: string) {
    const m = await this.providerMapping(a, localPatientRef);
    if (m.status !== 'ACTIVE') throw conflict(m.status === 'SUSPENDED' ? 'MAPPING_SUSPENDED' : 'MAPPING_REVOKED', 'the mapping is not active');
    const resolved = await this.empi.resolve(`partner:${a.clientKey}`, orgOf(a), localPatientRef);
    return { status: 'ACTIVE', localPatientRef, kiorlyPatientRef: await this.scopedRef(a, m.kupid), identityMerged: resolved.kupid !== m.kupid, assuranceAtLink: m.assuranceAtLink, linkedAt: m.linkedAt };
  }

  /** Reconciliation: this provider's own mappings with their current state, so revocations and suspensions reach it. */
  async list(a: PassportPartnerAuth, after?: string) {
    const rows = await this.db.$queryRaw<MappingRow[]>(Prisma.sql`SELECT * FROM "EmpiMapping" WHERE "orgRef"=${orgOf(a)} AND "mappingId" > ${after ?? ''} ORDER BY "mappingId" LIMIT 200`);
    return { items: rows.map((m) => ({ localPatientRef: m.localPatientRef, status: m.status, linkedAt: m.linkedAt, revokedAt: m.revokedAt, mappingId: m.mappingId })), next: rows.length === 200 ? rows[rows.length - 1]!.mappingId : null };
  }

  async providerChange(a: PassportPartnerAuth, localPatientRef: string, change: 'SUSPEND' | 'REVOKE', reason: string) {
    if (!reason?.trim()) throw badRequest('REASON_REQUIRED', 'a reason is required');
    const m = await this.providerMapping(a, localPatientRef);
    const actor = `partner:${a.clientKey}`;
    return this.empi.atomic([m.kupid], async (u) => {
      if (change === 'REVOKE') await u.registry.unlinkLocal({ mappingId: m.mappingId, at: this.empi.clock(), operatorRef: actor, reason }).catch(toHttp);
      else {
        await u.store.suspendMapping(m.mappingId, this.empi.clock()).catch(toHttp);
        await this.empi.audit(u, 'MAPPING_SUSPENDED', actor, m.kupid, m.mappingId, reason);
      }
      await this.event(u, 'EmpiRecordUnlinked', m.mappingId, { mappingId: m.mappingId, orgRef: m.orgRef, change });
      return { localPatientRef, status: change === 'REVOKE' ? 'REVOKED' : 'SUSPENDED' };
    });
  }

  private async event(u: Unit, type: 'EmpiRecordLinked' | 'EmpiRecordUnlinked', mappingId: string, payload: Record<string, string>) {
    const change = payload.change ?? 'LINK';
    await u.tx.outboxEvent.create({ data: { type, aggregateType: 'EmpiMapping', aggregateId: mappingId, target: 'INTERNAL', payload, dedupeKey: `empi:${type}:${mappingId}:${change}` } });
  }

  // ---- patient (or guardian) ----

  /** The person the caller may act for. A dependant is accepted only while the caller is their current guardian. */
  private async actingFor(sub: string, dependantId?: string | null) {
    if (!dependantId) return { sub, dependantId: null };
    const dep = await this.db.dependant.findUnique({ where: { id: dependantId } });
    const may = guardianMayShare(dep, sub, new Date());
    if (!may.allowed) throw forbidden(may.code, 'You cannot act for this person');
    return { sub, dependantId };
  }

  private async subject(sub: string, dependantId: string | null): Promise<Subject | null> {
    const [s] = await this.db.$queryRaw<Subject[]>(Prisma.sql`SELECT * FROM "EmpiSubject" WHERE "subjectKey"=${subjectKey(sub, dependantId)}`);
    return s ?? null;
  }

  /** One master identity per person, created the first time they take part. It starts unverified (IA0). */
  private ensureSubject(sub: string, dependantId: string | null): Promise<Subject> {
    const key = subjectKey(sub, dependantId);
    return this.empi.atomic([`subject:${key}`], async (u) => {
      const [s] = await u.tx.$queryRaw<Subject[]>(Prisma.sql`SELECT * FROM "EmpiSubject" WHERE "subjectKey"=${key}`);
      if (s) return s;
      const m = await u.registry.createMaster(this.empi.clock());
      await u.tx.$executeRaw(Prisma.sql`INSERT INTO "EmpiSubject" ("subjectKey","subjectSub","dependantId","kupid","createdAt") VALUES (${key},${sub},${dependantId},${m.kupid},${this.empi.clock()})`);
      await this.empi.audit(u, 'SUBJECT_BOUND', sub, m.kupid, m.kupid);
      return { subjectKey: key, subjectSub: sub, dependantId, kupid: m.kupid };
    });
  }

  /** The caller's identity reference (to quote when being verified in person) and its current assurance. */
  async identity(sub: string, dependantId?: string): Promise<any> {
    const who = await this.actingFor(sub, dependantId);
    const s = await this.ensureSubject(who.sub, who.dependantId);
    const a = await this.empi.assess(s.kupid);
    return { identityRef: s.kupid, assurance: a.level, verified: !a.legalIdentityNotEstablished };
  }

  async myRequests(sub: string) {
    const rows = await this.db.$queryRaw<LinkRequest[]>(Prisma.sql`SELECT * FROM "EmpiLinkRequest" WHERE "subjectSub"=${sub} AND "status"='PENDING' AND "expiresAt" > ${new Date().toISOString()} ORDER BY "createdAt" LIMIT 50`);
    return rows.map((r) => ({ ...this.view(r), dependantId: r.dependantId, providerOrgId: r.providerOrgId, providerProduct: r.product }));
  }

  /** The patient's confirmation. The request claim, the mapping, the audit and the event commit together. */
  async decide(sub: string, requestId: string, decision: 'approve' | 'deny') {
    const [r] = await this.db.$queryRaw<LinkRequest[]>(Prisma.sql`SELECT * FROM "EmpiLinkRequest" WHERE "requestId"=${requestId} AND "subjectSub"=${sub}`);
    if (!r) throw notFound('LINK_REQUEST_NOT_FOUND', 'link request not found');
    await this.actingFor(sub, r.dependantId);
    const claim = async (u: Unit, status: 'APPROVED' | 'DENIED') => {
      const n = await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiLinkRequest" SET "status"=${status},"decidedAt"=${this.empi.clock()} WHERE "requestId"=${requestId} AND "status"='PENDING' AND "expiresAt" > ${new Date().toISOString()}`);
      if (n !== 1) throw conflict('LINK_REQUEST_NOT_PENDING', 'the request was already decided or has expired');
    };
    if (decision === 'deny') return this.empi.atomic([], async (u) => { await claim(u, 'DENIED'); return { requestId, status: 'DENIED' }; });
    const s = await this.ensureSubject(sub, r.dependantId);
    return this.empi.atomic([s.kupid], async (u) => {
      await claim(u, 'APPROVED');
      const survivor = await u.registry.resolveSurvivor(s.kupid).catch(toHttp);
      const { level } = await this.empi.assessWith(u.tx, survivor);
      if (level !== 'IA3' && level !== 'IA4') throw new ApiError(422, 'IDENTITY_NOT_VERIFIED', 'Your identity has to be verified before records can be linked', { assurance: level });
      const m = await u.registry.linkLocal({
        kupid: survivor, orgRef: r.orgRef, localPatientRef: r.localPatientRef, mappingId: `map_${randomUUID()}`, at: this.empi.clock(),
        auth: { matchOutcome: 'VERIFIED_EXISTING', assurance: level, linkingAuthorized: true, centralMatchingPermitted: true },
      }).catch(toHttp);
      await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiLinkRequest" SET "mappingId"=${m.mappingId} WHERE "requestId"=${requestId}`);
      await this.empi.audit(u, 'MAPPING_CONFIRMED_BY_PATIENT', sub, survivor, m.mappingId);
      await this.event(u, 'EmpiRecordLinked', m.mappingId, { mappingId: m.mappingId, orgRef: r.orgRef });
      return { requestId, status: 'APPROVED', mappingId: m.mappingId };
    });
  }

  /** Every master that is, or was merged into, this person's identity. */
  private async lineage(kupid: string): Promise<string[]> {
    const rows = await this.db.$queryRaw<{ kupid: string }[]>(Prisma.sql`
      WITH RECURSIVE up AS (SELECT "kupid","mergedIntoKupid" FROM "EmpiMaster" WHERE "kupid"=${kupid}
        UNION SELECT m."kupid",m."mergedIntoKupid" FROM "EmpiMaster" m JOIN up ON m."kupid"=up."mergedIntoKupid"),
      all_ids AS (SELECT "kupid" FROM up UNION SELECT m."kupid" FROM "EmpiMaster" m JOIN all_ids a ON m."mergedIntoKupid"=a."kupid")
      SELECT "kupid" FROM all_ids`);
    return rows.map((r) => r.kupid);
  }

  private async mappingsOf(s: Subject) {
    const ids = await this.lineage(s.kupid);
    return this.db.$queryRaw<MappingRow[]>(Prisma.sql`SELECT * FROM "EmpiMapping" WHERE "kupid" IN (${Prisma.join(ids)}) ORDER BY "linkedAt" DESC LIMIT 200`);
  }

  async myLinks(sub: string, dependantId?: string) {
    const who = await this.actingFor(sub, dependantId);
    const s = await this.subject(who.sub, who.dependantId);
    return s ? (await this.mappingsOf(s)).map((m) => ({ mappingId: m.mappingId, provider: m.orgRef, status: m.status, linkedAt: m.linkedAt, revokedAt: m.revokedAt })) : [];
  }

  /** Consent withdrawal: the patient revokes a link at any time. */
  async withdraw(sub: string, mappingId: string, dependantId?: string) {
    const who = await this.actingFor(sub, dependantId);
    const s = await this.subject(who.sub, who.dependantId);
    const m = s ? (await this.mappingsOf(s)).find((x) => x.mappingId === mappingId) : undefined;
    if (!m) throw notFound('MAPPING_NOT_FOUND', 'link not found');
    return this.empi.atomic([m.kupid], async (u) => {
      await u.registry.unlinkLocal({ mappingId, at: this.empi.clock(), operatorRef: sub, reason: 'withdrawn by the patient' }).catch(toHttp);
      await this.event(u, 'EmpiRecordUnlinked', mappingId, { mappingId, orgRef: m.orgRef, change: 'REVOKE' });
      return { mappingId, status: 'REVOKED' };
    });
  }

  /** Account deletion: revoke the person's links and drop the account-to-identity binding. Idempotent. */
  async forget(sub: string) {
    const subjects = await this.db.$queryRaw<Subject[]>(Prisma.sql`SELECT * FROM "EmpiSubject" WHERE "subjectSub"=${sub}`);
    let revoked = 0;
    for (const s of subjects) {
      for (const m of (await this.mappingsOf(s)).filter((x) => x.status !== 'REVOKED')) {
        await this.empi.atomic([m.kupid], (u) => u.registry.unlinkLocal({ mappingId: m.mappingId, at: this.empi.clock(), operatorRef: 'account-deletion', reason: 'account deleted' }));
        revoked++;
      }
    }
    await this.db.$executeRaw(Prisma.sql`DELETE FROM "EmpiLinkRequest" WHERE "subjectSub"=${sub}`);
    const bindings = await this.db.$executeRaw(Prisma.sql`DELETE FROM "EmpiSubject" WHERE "subjectSub"=${sub}`);
    return { revoked, bindings };
  }
}
