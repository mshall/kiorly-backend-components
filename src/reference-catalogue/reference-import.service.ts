import { toWire } from '../common/engine-contract';
import { Injectable, Logger } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { REFERENCE_CATALOGUE_KINDS, REFERENCE_LICENCE_CODES, type ReferenceCatalogueKind } from '@kiorly/contracts';
import type { AuthUser } from '../common/auth';
import { ApiError, badRequest, conflict, forbidden, notFound, unprocessable } from '../common/errors';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import { buildRows, detectMapping, fieldsFor, type RowIssue } from './reference-mapping';
import { readTable, TableReadError } from './table-reader';
import { ReferenceCatalogueService } from './reference-catalogue.service';

export const MAX_UPLOAD_BYTES = 50 * 1024 * 1024;
/** Licence codes an import of each kind may carry. TEST_FIXTURE is refused unless the environment explicitly allows it (private test stacks only). */
const LICENCES: Record<ReferenceCatalogueKind, string[]> = {
  DRUG_EG: ['EDA_WRITTEN_PERMISSION', 'TEST_FIXTURE'], LAB_LOINC: ['LOINC_LICENCE', 'TEST_FIXTURE'],
  // contracts 1.70.0: the Playbook needs both the LOINC licence and the RSNA RadLex licence on record; the dental list is the platform's own curation
  RAD_LOINC_PLAYBOOK: ['LOINC_RADLEX_LICENCE', 'TEST_FIXTURE'], DENTAL_PROCEDURE_CURATED: [toWire('KIORLY_CURATED'), 'TEST_FIXTURE'],
};
const LARGE_REMOVAL_RATIO = 0.1;
const SAMPLE = 25;

export const allowTestFixture = (): boolean => process.env.NODE_ENV === 'test' || process.env.REFERENCE_ALLOW_TEST_FIXTURE === 'true';
const actorOf = (u: AuthUser) => ({ id: u.sub, email: u.email ? u.email.slice(0, 200) : null });
const isKind = (k: string): k is ReferenceCatalogueKind => (REFERENCE_CATALOGUE_KINDS as readonly string[]).includes(k);
const ID = /^rim_[a-z0-9]{6,64}$/;

export interface ImportCreateInput { sourceName?: unknown; sourceAsOf?: unknown; licenceCode?: unknown; licenceEvidenceRef?: unknown; sourceVersion?: unknown; mode?: unknown; note?: unknown; mapping?: unknown }

type Row = Record<string, any>;

/**
 * Reference catalogue imports (ADR-063). Flow: create (DRAFT, provenance and licence evidence required) -> upload the file (parse, validate, stage, diff -> VALIDATED, or DRAFT with errors) ->
 * submit (PENDING_APPROVAL) -> a DIFFERENT super admin approves (applied in ONE transaction) or rejects. Nothing is ever deleted: items are appended as new versions and closed, a withdrawn
 * item is a new WITHDRAWN version, and a rollback is a new import that republishes an earlier snapshot. The database repeats the two-person rule (CHECK) and append-only (triggers).
 * No row is invented here: every value comes from the uploaded file.
 */
@Injectable()
export class ReferenceImportService {
  private readonly log = new Logger('reference-import');
  constructor(private readonly prisma: PrismaService, private readonly catalogues: ReferenceCatalogueService) {}

  private audit(u: AuthUser, action: string, id: string | undefined, meta: Record<string, unknown>) {
    return this.prisma.auditLog.create({ data: { actor: u.sub, action: `reference.${action}`, resource: 'ReferenceImport', resourceId: id, metadata: meta as never } }).catch(() => undefined);
  }

  private async load(id: string): Promise<Row> {
    if (!ID.test(id)) throw notFound('IMPORT_NOT_FOUND', 'Import not found');
    const r = await this.prisma.referenceImport.findUnique({ where: { id } });
    if (!r) throw notFound('IMPORT_NOT_FOUND', 'Import not found');
    return r;
  }
  private catalogueOf(kind: string) {
    if (!isKind(kind)) throw badRequest('UNKNOWN_CATALOGUE', 'Unknown catalogue kind');
    return this.catalogues.ensure(kind);
  }

  // ───────────── create ─────────────

  async create(u: AuthUser, kind: string, b: ImportCreateInput) {
    const cat = await this.catalogueOf(kind);
    const k = cat.kind as ReferenceCatalogueKind;
    const str = (v: unknown, max: number) => (typeof v === 'string' ? v.trim().slice(0, max) : '');
    const sourceName = str(b.sourceName, 300), evidence = str(b.licenceEvidenceRef, 500), licence = toWire(str(b.licenceCode, 60)), version = str(b.sourceVersion, 100) || null, note = str(b.note, 1000) || null;
    if (sourceName.length < 3) throw badRequest('SOURCE_NAME_REQUIRED', 'Name the source of the file (organisation and file name)');
    if (evidence.length < 5) throw badRequest('LICENCE_EVIDENCE_REQUIRED', 'A reference to the licence or written permission is required (letter reference, e-mail reference or licence URL)');
    if (!LICENCES[k].includes(licence) || !(REFERENCE_LICENCE_CODES as readonly string[]).includes(licence)) throw badRequest('LICENCE_NOT_ALLOWED', `Licence ${licence || '(none)'} is not allowed for this catalogue`);
    if (licence === 'TEST_FIXTURE' && !allowTestFixture()) throw forbidden('TEST_FIXTURE_REFUSED', 'Test fixtures can only be imported in a test run; they are never catalogue content');
    if (k === 'LAB_LOINC' && licence === 'LOINC_LICENCE' && !version) throw badRequest('SOURCE_VERSION_REQUIRED', 'The LOINC release version (for example the number printed in the download) is required');
    if (k === 'RAD_LOINC_PLAYBOOK' && licence === 'LOINC_RADLEX_LICENCE' && !version) throw badRequest('SOURCE_VERSION_REQUIRED', 'The LOINC release that carries the Radiology Playbook (for example 2.80) is required');
    const asOfRaw = str(b.sourceAsOf, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOfRaw) || Number.isNaN(Date.parse(asOfRaw))) throw badRequest('AS_OF_REQUIRED', 'The as-of date of the source file is required (YYYY-MM-DD)');
    if (new Date(asOfRaw).getTime() > Date.now() + 86_400_000) throw badRequest('AS_OF_FUTURE', 'The as-of date cannot be in the future');
    const mode = b.mode === 'DELTA' ? 'DELTA' : 'FULL';
    let mapping: Record<string, string> | null = null;
    if (b.mapping !== undefined && b.mapping !== null) {
      if (typeof b.mapping !== 'object' || Array.isArray(b.mapping)) throw badRequest('BAD_MAPPING', 'mapping must be an object { field: "file header" }');
      const valid = new Set(fieldsFor(k).map((x) => x.key)); mapping = {};
      for (const [f, h] of Object.entries(b.mapping as Record<string, unknown>)) { if (!valid.has(f) || typeof h !== 'string') throw badRequest('BAD_MAPPING', `Unknown field ${f}`); mapping[f] = h.slice(0, 200); }
    }
    const id = newId('rim');
    const row = await this.prisma.referenceImport.create({ data: { id, catalogueId: cat.id, kind: k, mode, sourceName, licenceCode: licence, licenceEvidenceRef: evidence, sourceAsOf: new Date(asOfRaw), sourceVersion: version, note, mapping: mapping as never, createdBy: u.sub, createdByEmail: actorOf(u).email } });
    await this.audit(u, 'import_created', id, { kind: k, mode, licence, sourceAsOf: asOfRaw });
    return this.view(row);
  }

  // ───────────── upload, validate, stage, diff ─────────────

  async uploadFile(u: AuthUser, id: string, fileName: string, buf: Buffer) {
    const imp = await this.load(id);
    if (imp.createdBy !== u.sub) throw forbidden('NOT_THE_MAKER', 'Only the person who created the import can upload its file');
    if (!['DRAFT', 'VALIDATED'].includes(imp.status)) throw conflict('IMPORT_LOCKED', 'The file of a submitted or decided import cannot be replaced');
    if (imp.restoreOfSeq) throw conflict('RESTORE_HAS_NO_FILE', 'A rollback import has no file');
    if (!Buffer.isBuffer(buf) || buf.length === 0) throw badRequest('EMPTY_FILE', 'The file is empty');
    if (buf.length > MAX_UPLOAD_BYTES) throw new ApiError(413, 'PAYLOAD_TOO_LARGE', `The file is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB`);
    const kind = imp.kind as ReferenceCatalogueKind;
    let table;
    try { table = readTable(buf, fileName); } catch (e) { if (e instanceof TableReadError) throw badRequest(e.code, e.message); throw e; }
    const mapping = detectMapping(kind, table.headers, (imp.mapping ?? {}) as Record<string, string>);
    const built = buildRows(kind, table.headers, table.rows, mapping, { sourceVersion: imp.sourceVersion });
    const sha = createHash('sha256').update(buf).digest('hex');
    // a second submission of the byte-identical file adds nothing but is not an error: the diff will say so
    await this.prisma.$transaction(async (tx) => {
      await tx.referenceImportIssue.deleteMany({ where: { importId: id } });
      await tx.referenceImportRow.deleteMany({ where: { importId: id } });
      for (let i = 0; i < built.rows.length; i += 1000) {
        await tx.referenceImportRow.createMany({ data: built.rows.slice(i, i + 1000).map((r) => ({ importId: id, rowNo: r.rowNo, itemKey: r.itemKey, code: r.code, nameEn: r.nameEn, nameAr: r.nameAr, subtitle: r.subtitle, form: r.form, groupKey: r.groupKey, lifecycle: r.lifecycle, sortKey: r.sortKey, searchText: r.searchText, payload: r.payload as never, rowHash: r.rowHash })) });
      }
      if (built.issues.length) await tx.referenceImportIssue.createMany({ data: built.issues.map((x: RowIssue) => ({ importId: id, rowNo: x.rowNo, severity: x.severity, code: x.code, message: x.message.slice(0, 500) })) });
      await tx.referenceImport.update({ where: { id }, data: { fileName: fileName.slice(0, 200), fileSha256: sha, fileBytes: buf.length, rowCount: built.rows.length, errorCount: built.errorCount, warningCount: built.warningCount, warningsAcknowledged: false, status: 'DRAFT', distinctValues: { ...built.distinct, unmappedColumns: mapping.unmapped.slice(0, 50).map((value) => ({ value, count: 0 })) } as never, mapping: { ...(imp.mapping as object ?? {}), _detected: mapping.headerOf } as never, diffSummary: null as never } });
    }, { timeout: 120_000, maxWait: 20_000 });
    await this.audit(u, 'import_file_uploaded', id, { fileSha256: sha, bytes: buf.length, format: table.format, rows: built.rows.length, errors: built.errorCount, warnings: built.warningCount });
    return this.rediff(u, id, true);
  }

  /** Recomputes the diff against the catalogue as it is NOW and moves a clean DRAFT to VALIDATED. Also the way back after another import was applied in between. */
  async rediff(u: AuthUser, id: string, quiet = false) {
    const imp = await this.load(id);
    if (imp.createdBy !== u.sub && !quiet) throw forbidden('NOT_THE_MAKER', 'Only the person who created the import can refresh it');
    if (!['DRAFT', 'VALIDATED', 'PENDING_APPROVAL'].includes(imp.status)) throw conflict('IMPORT_LOCKED', 'The import is already decided');
    const diff = await this.computeDiff(imp);
    let warningCount = imp.warningCount;
    if (diff.largeRemoval && !(await this.prisma.referenceImportIssue.count({ where: { importId: id, code: 'LARGE_REMOVAL' } }))) {
      await this.prisma.referenceImportIssue.create({ data: { importId: id, rowNo: null, severity: 'WARNING', code: 'LARGE_REMOVAL', message: `This full file withdraws ${diff.withdrawn} of ${diff.currentActive} current items (more than ${LARGE_REMOVAL_RATIO * 100}%). Check that it is the complete list.` } });
      warningCount++;
    }
    const status = imp.status === 'PENDING_APPROVAL' ? 'PENDING_APPROVAL' : imp.errorCount === 0 && imp.rowCount > 0 ? 'VALIDATED' : 'DRAFT';
    const row = await this.prisma.referenceImport.update({ where: { id }, data: { diffSummary: diff as never, status, warningCount } });
    return this.view(row);
  }

  async computeDiff(imp: Row) {
    const cid = imp.catalogueId as string;
    const [agg] = await this.prisma.$queryRawUnsafe<Array<{ added: bigint; changed: bigint; unchanged: bigint; reinstated: bigint }>>(
      `SELECT count(*) FILTER (WHERE c.id IS NULL) AS added,
              count(*) FILTER (WHERE c.id IS NOT NULL AND c.status = 'ACTIVE' AND c."rowHash" <> r."rowHash") AS changed,
              count(*) FILTER (WHERE c.id IS NOT NULL AND c.status = 'ACTIVE' AND c."rowHash" = r."rowHash") AS unchanged,
              count(*) FILTER (WHERE c.id IS NOT NULL AND c.status = 'WITHDRAWN') AS reinstated
         FROM "ReferenceImportRow" r LEFT JOIN "ReferenceItem" c ON c."catalogueId" = $1 AND c."itemKey" = r."itemKey" AND c."isCurrent"
        WHERE r."importId" = $2`, cid, imp.id);
    const [w] = await this.prisma.$queryRawUnsafe<Array<{ withdrawn: bigint; active: bigint }>>(
      `SELECT count(*) FILTER (WHERE $3::boolean AND NOT EXISTS (SELECT 1 FROM "ReferenceImportRow" r WHERE r."importId" = $2 AND r."itemKey" = c."itemKey")) AS withdrawn, count(*) AS active
         FROM "ReferenceItem" c WHERE c."catalogueId" = $1 AND c."isCurrent" AND c.status = 'ACTIVE'`, cid, imp.id, imp.mode === 'FULL');
    const cat = await this.prisma.referenceCatalogue.findUnique({ where: { id: cid } });
    const withdrawn = Number(w!.withdrawn), currentActive = Number(w!.active);
    const samples = await this.samples(imp);
    return { baseSnapshotSeq: cat!.currentSnapshotSeq, added: Number(agg!.added), changed: Number(agg!.changed), unchanged: Number(agg!.unchanged), reinstated: Number(agg!.reinstated), withdrawn, currentActive, largeRemoval: currentActive > 0 && withdrawn / currentActive > LARGE_REMOVAL_RATIO, samples, computedAt: new Date().toISOString() };
  }

  private async samples(imp: Row) {
    const cid = imp.catalogueId as string;
    const added = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT r.code, r."nameEn" FROM "ReferenceImportRow" r WHERE r."importId" = $2 AND NOT EXISTS (SELECT 1 FROM "ReferenceItem" c WHERE c."catalogueId" = $1 AND c."itemKey" = r."itemKey" AND c."isCurrent") ORDER BY r."rowNo" LIMIT ${SAMPLE}`, cid, imp.id);
    const changedRows = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT r.code, r."nameEn" AS "newName", c."nameEn" AS "oldName", r."nameAr" AS "newAr", c."nameAr" AS "oldAr", r.payload AS "newPayload", c.payload AS "oldPayload", c.status
        FROM "ReferenceImportRow" r JOIN "ReferenceItem" c ON c."catalogueId" = $1 AND c."itemKey" = r."itemKey" AND c."isCurrent" WHERE r."importId" = $2 AND (c."rowHash" <> r."rowHash" OR c.status <> 'ACTIVE') ORDER BY r."rowNo" LIMIT ${SAMPLE}`, cid, imp.id);
    const changed = changedRows.map((x) => {
      const fields: Array<{ field: string; from: unknown; to: unknown }> = [];
      if (x.oldName !== x.newName) fields.push({ field: 'name', from: x.oldName, to: x.newName });
      if ((x.oldAr ?? null) !== (x.newAr ?? null)) fields.push({ field: 'nameAr', from: x.oldAr, to: x.newAr });
      for (const k of new Set([...Object.keys(x.oldPayload ?? {}), ...Object.keys(x.newPayload ?? {})])) if (JSON.stringify(x.oldPayload?.[k] ?? null) !== JSON.stringify(x.newPayload?.[k] ?? null)) fields.push({ field: k, from: x.oldPayload?.[k] ?? null, to: x.newPayload?.[k] ?? null });
      if (x.status !== 'ACTIVE') fields.push({ field: 'status', from: x.status, to: 'ACTIVE' });
      return { code: x.code, name: x.newName, fields: fields.slice(0, 12) };
    });
    const withdrawn = imp.mode === 'FULL' ? await this.prisma.$queryRawUnsafe<Row[]>(`SELECT c.code, c."nameEn" FROM "ReferenceItem" c WHERE c."catalogueId" = $1 AND c."isCurrent" AND c.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM "ReferenceImportRow" r WHERE r."importId" = $2 AND r."itemKey" = c."itemKey") ORDER BY c."sortKey" LIMIT ${SAMPLE}`, cid, imp.id) : [];
    return { added: added.map((x) => ({ code: x.code, name: x.nameEn })), changed, withdrawn: withdrawn.map((x) => ({ code: x.code, name: x.nameEn })) };
  }

  /** Every row of the diff as CSV (added, changed, withdrawn), for a reviewer who wants to see all of it. */
  async diffCsv(id: string): Promise<string> {
    const imp = await this.load(id); const cid = imp.catalogueId as string;
    const q = (s: unknown) => `"${String(s ?? '').replace(/"/g, '""')}"`;
    const lines = ['change,code,name'];
    const added = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT r.code, r."nameEn" FROM "ReferenceImportRow" r LEFT JOIN "ReferenceItem" c ON c."catalogueId" = $1 AND c."itemKey" = r."itemKey" AND c."isCurrent" WHERE r."importId" = $2 AND c.id IS NULL ORDER BY r."rowNo"`, cid, id);
    const changed = await this.prisma.$queryRawUnsafe<Row[]>(`SELECT r.code, r."nameEn" FROM "ReferenceImportRow" r JOIN "ReferenceItem" c ON c."catalogueId" = $1 AND c."itemKey" = r."itemKey" AND c."isCurrent" WHERE r."importId" = $2 AND (c."rowHash" <> r."rowHash" OR c.status <> 'ACTIVE') ORDER BY r."rowNo"`, cid, id);
    const withdrawn = imp.mode === 'FULL' ? await this.prisma.$queryRawUnsafe<Row[]>(`SELECT c.code, c."nameEn" FROM "ReferenceItem" c WHERE c."catalogueId" = $1 AND c."isCurrent" AND c.status = 'ACTIVE' AND NOT EXISTS (SELECT 1 FROM "ReferenceImportRow" r WHERE r."importId" = $2 AND r."itemKey" = c."itemKey") ORDER BY c."sortKey"`, cid, id) : [];
    for (const [t, rows] of [['ADDED', added], ['CHANGED', changed], ['WITHDRAWN', withdrawn]] as const) for (const r of rows) lines.push(`${t},${q(r.code)},${q(r.nameEn)}`);
    return lines.join('\r\n') + '\r\n';
  }

  // ───────────── workflow ─────────────

  async submit(u: AuthUser, id: string, b: { acknowledgeWarnings?: unknown }) {
    const imp = await this.load(id);
    if (imp.createdBy !== u.sub) throw forbidden('NOT_THE_MAKER', 'Only the person who created the import can submit it');
    if (imp.status !== 'VALIDATED') throw conflict('NOT_VALIDATED', 'Only a validated import (a file with no errors) can be submitted');
    if (imp.errorCount > 0) throw conflict('HAS_ERRORS', 'The file has errors');
    if (imp.warningCount > 0 && b.acknowledgeWarnings !== true) throw conflict('WARNINGS_NOT_ACKNOWLEDGED', 'Review the warnings and confirm that you accept them', { warningCount: imp.warningCount });
    const cat = await this.prisma.referenceCatalogue.findUnique({ where: { id: imp.catalogueId } });
    if ((imp.diffSummary as any)?.baseSnapshotSeq !== cat?.currentSnapshotSeq) throw conflict('BASE_CHANGED', 'The catalogue changed after this file was checked. Refresh the comparison first.');
    const row = await this.prisma.referenceImport.update({ where: { id }, data: { status: 'PENDING_APPROVAL', submittedAt: new Date(), warningsAcknowledged: imp.warningCount > 0 } });
    await this.audit(u, 'import_submitted', id, { rows: imp.rowCount, fileSha256: imp.fileSha256, diff: this.counts(imp.diffSummary) });
    return this.view(row);
  }

  async cancel(u: AuthUser, id: string) {
    const imp = await this.load(id);
    if (imp.createdBy !== u.sub) throw forbidden('NOT_THE_MAKER', 'Only the person who created the import can cancel it');
    if (!['DRAFT', 'VALIDATED', 'PENDING_APPROVAL'].includes(imp.status)) throw conflict('IMPORT_LOCKED', 'The import is already decided');
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.referenceImportRow.deleteMany({ where: { importId: id } });
      return tx.referenceImport.update({ where: { id }, data: { status: 'CANCELLED', decidedBy: u.sub, decidedAt: new Date() } });
    });
    await this.audit(u, 'import_cancelled', id, {});
    return this.view(row);
  }

  async reject(u: AuthUser, id: string, note: unknown) {
    const imp = await this.load(id);
    if (imp.status !== 'PENDING_APPROVAL') throw conflict('NOT_PENDING', 'Only an import waiting for approval can be rejected');
    if (imp.createdBy === u.sub) throw forbidden('TWO_PERSON_RULE', 'A different super admin must decide this import');
    const text = typeof note === 'string' ? note.trim().slice(0, 1000) : '';
    if (text.length < 3) throw badRequest('NOTE_REQUIRED', 'Give a reason for the rejection');
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.referenceImportRow.deleteMany({ where: { importId: id } });
      return tx.referenceImport.update({ where: { id }, data: { status: 'REJECTED', decidedBy: u.sub, decidedAt: new Date(), decisionNote: text } });
    });
    await this.audit(u, 'import_rejected', id, { note: text.slice(0, 200) });
    return this.view(row);
  }

  async approve(u: AuthUser, id: string, note: unknown) {
    const imp = await this.load(id);
    if (imp.status !== 'PENDING_APPROVAL') throw conflict('NOT_PENDING', 'Only an import waiting for approval can be approved');
    if (imp.createdBy === u.sub) throw forbidden('TWO_PERSON_RULE', 'A different super admin must approve this import');
    if (imp.licenceCode === 'TEST_FIXTURE' && !allowTestFixture()) throw forbidden('TEST_FIXTURE_REFUSED', 'Test fixtures are never applied outside a test run');
    const text = typeof note === 'string' ? note.trim().slice(0, 1000) : null;
    const result = await this.apply(u, imp, text);
    await this.audit(u, 'import_applied', id, { snapshotSeq: result.snapshotSeq, ...this.counts(result.diff), fileSha256: imp.fileSha256, kind: imp.kind });
    return this.view(await this.load(id));
  }

  /** One transaction: lock the catalogue, close the changed versions, append the new ones (and tombstones for a full file), advance the snapshot sequence, supersede the previous applied import. */
  private async apply(u: AuthUser, imp: Row, note: string | null) {
    const cid = imp.catalogueId as string;
    return this.prisma.$transaction(async (tx) => {
      const [cat] = await tx.$queryRawUnsafe<Array<{ currentSnapshotSeq: number }>>(`SELECT "currentSnapshotSeq" FROM "ReferenceCatalogue" WHERE id = $1 FOR UPDATE`, cid);
      if (!cat) throw notFound('CATALOGUE_NOT_FOUND', 'Catalogue not found');
      const base = (imp.diffSummary as any)?.baseSnapshotSeq;
      if (base !== cat.currentSnapshotSeq) throw conflict('BASE_CHANGED', 'Another import was applied after this one was checked. The maker must refresh the comparison and submit again.');
      const staged = await tx.referenceImportRow.count({ where: { importId: imp.id } });
      if (staged !== imp.rowCount || (staged === 0 && !imp.restoreOfSeq)) throw unprocessable('STAGING_MISSING', 'The checked rows are no longer available; upload the file again');
      const seq = cat.currentSnapshotSeq + 1;
      await tx.$executeRawUnsafe(`CREATE TEMP TABLE _rc_apply ON COMMIT DROP AS
        SELECT r."itemKey", r.code, r."nameEn", r."nameAr", r.subtitle, r.form, r."groupKey", r.lifecycle, r."sortKey", r."searchText", r.payload, r."rowHash", 'ACTIVE'::text AS status, c.id AS old_id, COALESCE(c.version, 0) + 1 AS version
          FROM "ReferenceImportRow" r LEFT JOIN "ReferenceItem" c ON c."catalogueId" = $1 AND c."itemKey" = r."itemKey" AND c."isCurrent"
         WHERE r."importId" = $2 AND (c.id IS NULL OR c."rowHash" <> r."rowHash" OR c.status <> 'ACTIVE')
        UNION ALL
        SELECT c."itemKey", c.code, c."nameEn", c."nameAr", c.subtitle, c.form, c."groupKey", c.lifecycle, c."sortKey", c."searchText", c.payload, c."rowHash", 'WITHDRAWN', c.id, c.version + 1
          FROM "ReferenceItem" c
         WHERE c."catalogueId" = $1 AND c."isCurrent" AND c.status = 'ACTIVE' AND $3::boolean AND NOT EXISTS (SELECT 1 FROM "ReferenceImportRow" r WHERE r."importId" = $2 AND r."itemKey" = c."itemKey")`, cid, imp.id, imp.mode === 'FULL');
      const [t] = await tx.$queryRawUnsafe<Array<{ added: bigint; changed: bigint; withdrawn: bigint }>>(`SELECT count(*) FILTER (WHERE status = 'ACTIVE' AND old_id IS NULL) AS added, count(*) FILTER (WHERE status = 'ACTIVE' AND old_id IS NOT NULL) AS changed, count(*) FILTER (WHERE status = 'WITHDRAWN') AS withdrawn FROM _rc_apply`);
      await tx.$executeRawUnsafe(`UPDATE "ReferenceItem" SET "effectiveTo" = now(), "isCurrent" = false WHERE id IN (SELECT old_id FROM _rc_apply WHERE old_id IS NOT NULL)`);
      await tx.$executeRawUnsafe(`INSERT INTO "ReferenceItem" (id, "catalogueId", "itemKey", version, status, code, "nameEn", "nameAr", subtitle, form, "groupKey", lifecycle, "sortKey", "searchText", payload, "rowHash", "importId", "snapshotSeq", "sourceName", "sourceAsOf", "sourceVersion", "licenceCode")
        SELECT 'ri_' || replace(gen_random_uuid()::text, '-', ''), $1, "itemKey", version, status, code, "nameEn", "nameAr", subtitle, form, "groupKey", lifecycle, "sortKey", "searchText", payload, "rowHash", $2, $3, $4, $5::date, $6, $7 FROM _rc_apply`, cid, imp.id, seq, imp.sourceName, imp.sourceAsOf, imp.sourceVersion, imp.licenceCode);
      const [n] = await tx.$queryRawUnsafe<Array<{ n: bigint }>>(`SELECT count(*) AS n FROM "ReferenceItem" WHERE "catalogueId" = $1 AND "isCurrent" AND status = 'ACTIVE'`, cid);
      await tx.referenceCatalogue.update({ where: { id: cid }, data: { currentSnapshotSeq: seq, licenceCode: imp.licenceCode, asOf: imp.sourceAsOf, sourceName: imp.sourceName, sourceVersion: imp.sourceVersion, itemCount: Number(n!.n) } });
      await tx.referenceImport.updateMany({ where: { catalogueId: cid, status: 'APPLIED' }, data: { status: 'SUPERSEDED' } });
      const diff = { ...(imp.diffSummary as object), applied: { added: Number(t!.added), changed: Number(t!.changed), withdrawn: Number(t!.withdrawn) }, appliedAt: new Date().toISOString() };
      await tx.referenceImport.update({ where: { id: imp.id }, data: { status: 'APPLIED', decidedBy: u.sub, decidedAt: new Date(), decisionNote: note, appliedSnapshotSeq: seq, diffSummary: diff as never } });
      await tx.referenceImportRow.deleteMany({ where: { importId: imp.id } });
      return { snapshotSeq: seq, diff };
    }, { timeout: 180_000, maxWait: 20_000 });
  }

  /** Rollback: a NEW import (maker-checker like any other) that republishes the catalogue exactly as it was at an earlier snapshot. Nothing is deleted. */
  async restore(u: AuthUser, kind: string, b: { toSnapshotSeq?: unknown; note?: unknown }) {
    const cat = await this.catalogueOf(kind);
    const seq = Number(b.toSnapshotSeq);
    if (!Number.isInteger(seq) || seq < 1 || seq >= cat.currentSnapshotSeq) throw badRequest('BAD_SNAPSHOT', 'Choose an earlier snapshot of this catalogue');
    const origin = await this.prisma.referenceImport.findFirst({ where: { catalogueId: cat.id, appliedSnapshotSeq: seq } });
    if (!origin) throw notFound('SNAPSHOT_NOT_FOUND', 'That snapshot has no import record');
    const id = newId('rim');
    const note = typeof b.note === 'string' ? b.note.trim().slice(0, 1000) : null;
    const row = await this.prisma.$transaction(async (tx) => {
      await tx.referenceImport.create({ data: { id, catalogueId: cat.id, kind: cat.kind, mode: 'FULL', restoreOfSeq: seq, sourceName: `Restore of snapshot ${seq}: ${origin.sourceName}`.slice(0, 300), licenceCode: origin.licenceCode, licenceEvidenceRef: `Restore of snapshot ${seq} (import ${origin.id}); original evidence: ${origin.licenceEvidenceRef}`.slice(0, 500), sourceAsOf: origin.sourceAsOf, sourceVersion: origin.sourceVersion, note, createdBy: u.sub, createdByEmail: actorOf(u).email } });
      await tx.$executeRawUnsafe(`INSERT INTO "ReferenceImportRow" ("importId", "rowNo", "itemKey", code, "nameEn", "nameAr", subtitle, form, "groupKey", lifecycle, "sortKey", "searchText", payload, "rowHash")
        SELECT $2, row_number() OVER (ORDER BY i."itemKey"), i."itemKey", i.code, i."nameEn", i."nameAr", i.subtitle, i.form, i."groupKey", i.lifecycle, i."sortKey", i."searchText", i.payload, i."rowHash"
          FROM "ReferenceItem" i WHERE i."catalogueId" = $1 AND i.status = 'ACTIVE' AND i."snapshotSeq" <= $3
           AND i.version = (SELECT max(j.version) FROM "ReferenceItem" j WHERE j."catalogueId" = i."catalogueId" AND j."itemKey" = i."itemKey" AND j."snapshotSeq" <= $3)`, cat.id, id, seq);
      const n = await tx.referenceImportRow.count({ where: { importId: id } });
      return tx.referenceImport.update({ where: { id }, data: { rowCount: n, status: 'VALIDATED' } });
    }, { timeout: 120_000 });
    await this.audit(u, 'import_restore_created', id, { kind: cat.kind, toSnapshotSeq: seq });
    const view = await this.rediff(u, row.id, true);
    return view;
  }

  // ───────────── reading ─────────────

  private counts(d: any) { return d ? { added: d.added, changed: d.changed, unchanged: d.unchanged, withdrawn: d.withdrawn, reinstated: d.reinstated } : {}; }

  view(r: Row) {
    return {
      id: r.id, kind: r.kind, status: r.status, mode: r.mode, restoreOfSeq: r.restoreOfSeq ?? null, fileName: r.fileName ?? null, fileSha256: r.fileSha256 ?? null, fileBytes: r.fileBytes ?? null, rowCount: r.rowCount,
      sourceName: r.sourceName, licenceCode: r.licenceCode, licenceEvidenceRef: r.licenceEvidenceRef, sourceAsOf: (r.sourceAsOf as Date).toISOString().slice(0, 10), sourceVersion: r.sourceVersion ?? null, note: r.note ?? null,
      errorCount: r.errorCount, warningCount: r.warningCount, warningsAcknowledged: r.warningsAcknowledged, mapping: r.mapping ?? null, distinctValues: r.distinctValues ?? null, diff: r.diffSummary ?? null,
      createdBy: r.createdBy, createdByEmail: r.createdByEmail ?? null, createdAt: r.createdAt, submittedAt: r.submittedAt ?? null, decidedBy: r.decidedBy ?? null, decidedAt: r.decidedAt ?? null, decisionNote: r.decisionNote ?? null, appliedSnapshotSeq: r.appliedSnapshotSeq ?? null,
    };
  }

  async list(kind: string) {
    const cat = await this.catalogueOf(kind);
    const rows = await this.prisma.referenceImport.findMany({ where: { catalogueId: cat.id }, orderBy: { createdAt: 'desc' }, take: 100 });
    return { items: rows.map((r) => ({ ...this.view(r), mapping: undefined, distinctValues: undefined })) };
  }

  async get(id: string) { return this.view(await this.load(id)); }

  async issues(id: string, q: { severity?: string; cursor?: string }) {
    await this.load(id);
    const after = Number(q.cursor); const take = 100;
    const rows = await this.prisma.referenceImportIssue.findMany({ where: { importId: id, ...(q.severity === 'ERROR' || q.severity === 'WARNING' ? { severity: q.severity } : {}), ...(Number.isInteger(after) && after > 0 ? { id: { gt: after } } : {}) }, orderBy: { id: 'asc' }, take: take + 1 });
    return { items: rows.slice(0, take), nextCursor: rows.length > take ? String(rows[take - 1]!.id) : null };
  }
}
