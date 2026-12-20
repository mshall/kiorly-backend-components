import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { conflict, forbidden, notFound } from '../common/errors';
import { Prisma } from '@kiorly/prisma-client';
import { PrismaService } from '../prisma/prisma.service';
import { EmpiService, toHttp, type Unit } from './empi.service';

interface LinkRow { id: string; sub: string; dependantId: string | null; clinicId: string; kiorlyPatientId: string; status: string }
export type MigrationClass = 'ELIGIBLE' | 'ALREADY_MAPPED' | 'NEEDS_VERIFICATION' | 'CONFLICT';

/**
 * Identity Resolution Center operations (V4.3 item 17) and the migration of historical KiorlyPatientLink rows (item 18).
 * Suspension is immediate and by one person; reinstating needs a different super admin. Nothing here merges clinical records, permissions or money.
 */
@Injectable()
export class EmpiResolutionService {
  constructor(private readonly db: PrismaService, private readonly empi: EmpiService) {}

  async queue() {
    const age = (at: string) => Math.max(0, Math.floor((Date.parse(this.empi.clock()) - Date.parse(at)) / 3_600_000));
    const proposals = await this.db.$queryRaw<{ proposalId: string; kind: string; createdAt: string }[]>(Prisma.sql`SELECT "proposalId","kind","createdAt" FROM "EmpiMergeProposal" WHERE "status"='PROPOSED' ORDER BY "createdAt" LIMIT 100`);
    const sources = await this.db.$queryRaw<{ sourceRef: string; createdAt: string }[]>(Prisma.sql`SELECT "sourceRef","createdAt" FROM "EmpiVerifierSource" WHERE "status"='PENDING' ORDER BY "createdAt" LIMIT 100`);
    const mappings = await this.db.$queryRaw<{ mappingId: string; orgRef: string; linkedAt: string }[]>(Prisma.sql`SELECT "mappingId","orgRef","linkedAt" FROM "EmpiMapping" WHERE "status"='SUSPENDED' ORDER BY "linkedAt" LIMIT 100`);
    const identities = await this.db.$queryRaw<{ kupid: string }[]>(Prisma.sql`SELECT "kupid" FROM "EmpiMaster" WHERE "status"='SUSPENDED' ORDER BY "createdAt" LIMIT 100`);
    return {
      proposals: proposals.map((p) => ({ ...p, ageHours: age(p.createdAt) })),
      pendingSources: sources.map((s) => ({ ...s, ageHours: age(s.createdAt) })),
      suspendedMappings: mappings,
      suspendedIdentities: identities,
    };
  }

  private async mappingRow(mappingId: string) {
    const [m] = await this.db.$queryRaw<{ kupid: string }[]>(Prisma.sql`SELECT "kupid" FROM "EmpiMapping" WHERE "mappingId"=${mappingId}`);
    if (!m) throw notFound('MAPPING_NOT_FOUND', 'mapping not found');
    return m;
  }

  /** The person who suspended something cannot be the one to reinstate it. */
  private async requireOtherPerson(u: Unit, action: string, refId: string, actor: string) {
    const [last] = await u.tx.$queryRaw<{ operatorRef: string | null }[]>(Prisma.sql`SELECT "operatorRef" FROM "EmpiAudit" WHERE "action"=${action} AND "refId"=${refId} ORDER BY "id" DESC LIMIT 1`);
    if (last?.operatorRef === actor) throw forbidden('MAKER_CHECKER_REQUIRED', 'the person who suspended it cannot reinstate it');
  }

  async suspendMapping(actor: string, mappingId: string, reason: string) {
    const m = await this.mappingRow(mappingId);
    return this.empi.atomic([m.kupid], async (u) => {
      await u.store.suspendMapping(mappingId, this.empi.clock()).catch(toHttp);
      await this.empi.audit(u, 'MAPPING_SUSPENDED', actor, m.kupid, mappingId, reason);
      return { mappingId, status: 'SUSPENDED' };
    });
  }

  async reinstateMapping(actor: string, mappingId: string, reason: string) {
    const m = await this.mappingRow(mappingId);
    return this.empi.atomic([m.kupid], async (u) => {
      await this.requireOtherPerson(u, 'MAPPING_SUSPENDED', mappingId, actor);
      const n = await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiMapping" SET "status"='ACTIVE' WHERE "mappingId"=${mappingId} AND "status"='SUSPENDED'`);
      if (n !== 1) throw conflict('MAPPING_NOT_SUSPENDED', 'only a suspended mapping can be reinstated');
      await this.empi.audit(u, 'MAPPING_REINSTATED', actor, m.kupid, mappingId, reason);
      return { mappingId, status: 'ACTIVE' };
    });
  }

  private setMaster(actor: string, kupid: string, from: 'ACTIVE' | 'SUSPENDED', to: 'ACTIVE' | 'SUSPENDED', reason: string) {
    return this.empi.atomic([kupid], async (u) => {
      if (!(await u.store.getMaster(kupid))) throw notFound('MASTER_NOT_FOUND', 'identity not found');
      if (to === 'ACTIVE') await this.requireOtherPerson(u, 'MASTER_SUSPENDED', kupid, actor);
      const n = await u.tx.$executeRaw(Prisma.sql`UPDATE "EmpiMaster" SET "status"=${to} WHERE "kupid"=${kupid} AND "status"=${from}`);
      if (n !== 1) throw conflict('MASTER_STATE_CONFLICT', `identity is not ${from}`);
      await this.empi.audit(u, to === 'SUSPENDED' ? 'MASTER_SUSPENDED' : 'MASTER_REINSTATED', actor, kupid, kupid, reason);
      return { kupid, status: to };
    });
  }

  /** A disputed identity takes no new link, document or merge until reinstated. */
  suspendMaster(actor: string, kupid: string, reason: string) { return this.setMaster(actor, kupid, 'ACTIVE', 'SUSPENDED', reason); }
  reinstateMaster(actor: string, kupid: string, reason: string) { return this.setMaster(actor, kupid, 'SUSPENDED', 'ACTIVE', reason); }

  // ---- historical links ----

  private async classify() {
    const links = await this.db.$queryRaw<LinkRow[]>(Prisma.sql`SELECT "id","sub","dependantId","clinicId","kiorlyPatientId","status" FROM "KiorlyPatientLink" ORDER BY "id" LIMIT 20000`);
    const person = (l: LinkRow) => (l.dependantId ? `${l.sub}#${l.dependantId}` : l.sub);
    const people = new Map<string, Set<string>>(); const records = new Map<string, Set<string>>();
    const add = (m: Map<string, Set<string>>, k: string, v: string) => { (m.get(k) ?? m.set(k, new Set()).get(k)!).add(v); };
    for (const l of links) { add(people, `${l.clinicId}|${l.kiorlyPatientId}`, person(l)); add(records, `${l.clinicId}|${person(l)}`, l.kiorlyPatientId); }
    const subjects = new Map((await this.db.$queryRaw<{ subjectKey: string; kupid: string }[]>(Prisma.sql`SELECT "subjectKey","kupid" FROM "EmpiSubject"`)).map((s) => [s.subjectKey, s.kupid]));
    const mapped = new Set((await this.db.$queryRaw<{ orgRef: string; localPatientRef: string }[]>(Prisma.sql`SELECT "orgRef","localPatientRef" FROM "EmpiMapping" WHERE "status" IN ('ACTIVE','SUSPENDED')`)).map((m) => `${m.orgRef}|${m.localPatientRef}`));
    const out: { linkId: string; orgRef: string; localPatientRef: string; kupid: string | null; class: MigrationClass; reason?: string }[] = [];
    for (const l of links) {
      const orgRef = `CLINIC:${l.clinicId}`;
      const base = { linkId: l.id, orgRef, localPatientRef: l.kiorlyPatientId, kupid: subjects.get(person(l)) ?? null };
      if (mapped.has(`${orgRef}|${l.kiorlyPatientId}`)) out.push({ ...base, class: 'ALREADY_MAPPED' });
      else if (l.status !== 'LINKED') out.push({ ...base, class: 'CONFLICT', reason: `link status ${l.status}` });
      else if (people.get(`${l.clinicId}|${l.kiorlyPatientId}`)!.size > 1) out.push({ ...base, class: 'CONFLICT', reason: 'one clinic record claimed by more than one person' });
      else if (records.get(`${l.clinicId}|${person(l)}`)!.size > 1) out.push({ ...base, class: 'CONFLICT', reason: 'one person holds more than one record at this clinic' });
      else {
        // Contact or demographic similarity never qualifies: only verified evidence on the person's own identity.
        const level = base.kupid ? (await this.empi.assess(base.kupid)).level : 'IA0';
        out.push({ ...base, class: level === 'IA3' || level === 'IA4' ? 'ELIGIBLE' : 'NEEDS_VERIFICATION' });
      }
    }
    return out;
  }

  private summary(items: Awaited<ReturnType<EmpiResolutionService['classify']>>) {
    const counts: Record<MigrationClass, number> = { ELIGIBLE: 0, ALREADY_MAPPED: 0, NEEDS_VERIFICATION: 0, CONFLICT: 0 };
    for (const i of items) counts[i.class]++;
    return counts;
  }

  /** Reads only. */
  async dryRun() {
    const items = await this.classify();
    return { counts: this.summary(items), exceptions: items.filter((i) => i.class === 'CONFLICT').slice(0, 200).map(({ linkId, orgRef, reason }) => ({ linkId, orgRef, reason })) };
  }

  /** Links only ELIGIBLE rows, tagged with a run id so the run can be undone. Historical rows are left as they are. */
  async apply(actor: string, reason: string) {
    const runId = `mig_${randomUUID()}`;
    const items = await this.classify();
    let linked = 0; const failed: { linkId: string; code: string }[] = [];
    for (const i of items.filter((x) => x.class === 'ELIGIBLE')) {
      try {
        await this.empi.atomic([i.kupid!], async (u) => {
          const { level } = await this.empi.assessWith(u.tx, i.kupid!);
          const m = await u.registry.linkLocal({
            kupid: i.kupid!, orgRef: i.orgRef, localPatientRef: i.localPatientRef, mappingId: `map_${randomUUID()}`, at: this.empi.clock(),
            auth: { matchOutcome: 'VERIFIED_EXISTING', assurance: level, linkingAuthorized: true, centralMatchingPermitted: true },
          });
          await u.store.appendAudit({ at: this.empi.clock(), action: 'MIGRATION_LINKED', kupid: i.kupid!, refId: runId, operatorRef: actor, approverRef: m.mappingId, reason } as never);
        });
        linked++;
      } catch (e) {
        failed.push({ linkId: i.linkId, code: (e as { code?: string }).code ?? 'ERROR' });
      }
    }
    return { runId, counts: this.summary(items), linked, failed: failed.slice(0, 200) };
  }

  async rollback(actor: string, runId: string, reason: string) {
    const rows = await this.db.$queryRaw<{ kupid: string; mappingId: string }[]>(Prisma.sql`SELECT "kupid","approverRef" AS "mappingId" FROM "EmpiAudit" WHERE "action"='MIGRATION_LINKED' AND "refId"=${runId}`);
    if (!rows.length) throw notFound('MIGRATION_RUN_NOT_FOUND', 'no such migration run');
    let revoked = 0;
    for (const r of rows) {
      revoked += await this.empi.atomic([r.kupid], async (u) => {
        if (!(await u.store.revokeMapping(r.mappingId, this.empi.clock(), `migration rollback: ${reason}`, actor))) return 0; // already revoked
        await this.empi.audit(u, 'MAPPING_UNLINKED', actor, r.kupid, r.mappingId, reason);
        return 1;
      });
    }
    return { runId, revoked };
  }
}
