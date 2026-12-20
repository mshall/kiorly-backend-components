import { createHash } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { createCdnPurgePort } from '../platform/platform-public';
import { cdnPurgeMode, siteEnvironment } from '../common/cdn-purge-mode';
import type { AuthUser } from '../common/auth';
import { badRequest, conflict, forbidden, notFound, unprocessable } from '../common/errors';
import { newId } from '../common/ids';
import { PrismaService } from '../prisma/prisma.service';
import { assertControlCenterCapability } from './control-center-enablement-guard';
import {
  assertContentType, assertSlug, assertSurface, canTransition,
  applyPageBlockOps, cmsPublishDenial, comparePayloads, validateCmsMediaMeta, validatePageBlocks,
  workspaceForCmsSurface, CMS_CONTENT_TYPES, CMS_HUB_LINKS, CMS_MEDIA_ALLOWED_MIME, CMS_MEDIA_MAX_BYTES,
  CMS_PAGE_BLOCKS, CMS_PIPELINE, CMS_SURFACE_ACCESS, CMS_SURFACES, CMS_TEMPLATES, CMS_WORKFLOW_STATES,
  isEditableStatus, stableJson, validateCmsPayload, type CmsCapabilities, type CmsContentType,
  type CmsDocumentPayload, type CmsSurface, type CmsWorkflowState,
} from './control-center-cms-publish';
import {
  assertCmsResourceAccess,
  cmsDocumentScopeWhere,
  cmsPrincipalCanAccessSurface,
  cmsPrincipalCapabilities,
  cmsPrincipalSurfaces,
  cmsScopeFor,
  resolveCmsMarkets,
} from './control-center-cms-scope';
import {
  cmsPublishIdempotencyKey,
  cmsPurgePathsForDocument,
} from './control-center-cms-publish.pipeline';

const CMS_SCHEDULER_ACTOR: AuthUser = { sub: 'system:cms-scheduler', roles: ['platform_owner'] };
const RUN_LEASE_MS = 5 * 60_000;

type DocRow = {
  id: string; type: string; slug: string; surface: string; market: string; status: string;
  currentVersion: number; publishedVersion: number | null; createdBy: string; updatedBy: string;
  createdAt: Date; updatedAt: Date; scheduledPublishAt: Date | null; expiresAt: Date | null;
};
type VerRow = {
  id: string; documentId: string; version: number; status: string; payload: unknown; checksum: string;
  previewToken: string | null; createdBy: string; createdAt: Date; reason: string | null;
  decidedBy: string | null; decidedAt: Date | null; decisionNote: string | null;
  validatedAt: Date | null; previewedAt: Date | null; publishedAt: Date | null; verifiedAt: Date | null;
  scheduledPublishAt: Date | null; expiresAt: Date | null; rolledBackFromVersion: number | null;
};

/**
 * ENT-02 CMS publishing workflow. Lives under the existing Control Center content hub — reuses SEO / landing / plans
 * links and adds Draft→Publish→Verify→Rollback for approved editorial types. OFF until CONTROL_CENTER_CMS_PUBLISH_ENABLED=true.
 * Publish writes CmsPublishStaging rows consumed by the SEO/static pipeline (activation still flag-gated).
 */
@Injectable()
export class ControlCenterCmsPublishService {
  constructor(private readonly prisma: PrismaService) {}

  private assertEnabled() {
    const d = cmsPublishDenial();
    if (d) throw forbidden(d.code, d.message, { key: d.key, scope: d.scope });
  }

  private caps(u: AuthUser, need: keyof CmsCapabilities): CmsCapabilities {
    const c = cmsPrincipalCapabilities(u);
    if (!c[need]) throw forbidden('FORBIDDEN_ROLE', 'Insufficient role for this CMS publishing action', { capability: need });
    return c;
  }

  /** CMS-10: product-isolation ABAC on surface (marketplace editor ≠ business content). */
  private assertSurfaceAccess(u: AuthUser, surface: string, need: keyof CmsCapabilities) {
    const s = String(surface).toLowerCase() as CmsSurface;
    if (!(CMS_SURFACES as readonly string[]).includes(s)) {
      throw badRequest('INVALID_SURFACE', `surface must be one of ${CMS_SURFACES.join(', ')}`);
    }
    if (!cmsPrincipalCanAccessSurface(u, s, need)) {
      throw forbidden('FORBIDDEN_SURFACE', `CMS ${need} denied for surface ${s}`, {
        surface: s,
        workspace: workspaceForCmsSurface(s),
        capability: need,
      });
    }
    return s;
  }

  /**
   * R10-03: assignment-preserving resource ABAC (product × market × type × locale × resource × action).
   * Surface role gate remains; country/locale/type must sit on ONE eligible assignment.
   */
  private assertCmsDocAccess(
    u: AuthUser,
    doc: { surface: string; market: string; type?: string; id?: string },
    need: keyof CmsCapabilities,
    locales?: readonly string[],
  ) {
    const surface = this.assertSurfaceAccess(u, doc.surface, need);
    const decision = assertCmsResourceAccess({
      principal: u,
      surface,
      market: doc.market,
      contentType: doc.type,
      locales,
      resourceId: doc.id,
      need,
    });
    if (!decision.ok) {
      throw forbidden(
        decision.reason === 'FORBIDDEN_SURFACE' ? 'FORBIDDEN_SURFACE' : 'FORBIDDEN_SCOPE',
        decision.detail,
        { surface, market: doc.market, reason: decision.reason, capability: need },
      );
    }
    return surface;
  }

  /** Locales present on a version payload (for ABAC locale checks). */
  private localesOfPayload(payload: unknown): string[] {
    if (!payload || typeof payload !== 'object') return [];
    const locales = (payload as { locales?: Record<string, unknown> }).locales;
    if (!locales || typeof locales !== 'object') return [];
    return Object.keys(locales).map((k) => k.toLowerCase());
  }

  private audit(u: AuthUser, action: string, resourceId: string, metadata: Record<string, unknown>) {
    return this.prisma.auditLog.create({
      data: { actor: u.sub, action: `cms.publish.${action}`, resource: 'CmsContentDocument', resourceId, metadata: metadata as object },
    }).catch(() => undefined);
  }

  private parseTypeSlug(input: { type?: unknown; slug?: unknown; surface?: unknown; market?: unknown }) {
    try {
      const type = assertContentType(input.type);
      const slug = assertSlug(input.slug);
      const surface = assertSurface(input.surface, type);
      const market = typeof input.market === 'string' && /^[A-Z]{2}$/.test(input.market.trim().toUpperCase())
        ? input.market.trim().toUpperCase() : 'EG';
      return { type, slug, surface, market };
    } catch (e) {
      const err = e as { code?: string; message?: string };
      throw badRequest(err.code ?? 'INVALID_INPUT', err.message ?? 'invalid input');
    }
  }

  private viewDoc(d: DocRow) {
    return {
      id: d.id, type: d.type, slug: d.slug, surface: d.surface, market: d.market, status: d.status,
      currentVersion: d.currentVersion, publishedVersion: d.publishedVersion,
      scheduledPublishAt: d.scheduledPublishAt?.toISOString() ?? null, expiresAt: d.expiresAt?.toISOString() ?? null,
      createdBy: d.createdBy, updatedBy: d.updatedBy, createdAt: d.createdAt.toISOString(), updatedAt: d.updatedAt.toISOString(),
    };
  }

  private viewVer(v: VerRow, includePayload = false) {
    return {
      id: v.id, documentId: v.documentId, version: v.version, status: v.status, checksum: v.checksum,
      previewToken: v.previewToken, createdBy: v.createdBy, createdAt: v.createdAt.toISOString(), reason: v.reason,
      decidedBy: v.decidedBy, decidedAt: v.decidedAt?.toISOString() ?? null, decisionNote: v.decisionNote,
      validatedAt: v.validatedAt?.toISOString() ?? null, previewedAt: v.previewedAt?.toISOString() ?? null,
      publishedAt: v.publishedAt?.toISOString() ?? null, verifiedAt: v.verifiedAt?.toISOString() ?? null,
      scheduledPublishAt: v.scheduledPublishAt?.toISOString() ?? null, expiresAt: v.expiresAt?.toISOString() ?? null,
      rolledBackFromVersion: v.rolledBackFromVersion,
      ...(includePayload ? { payload: v.payload } : {}),
    };
  }

  /** Catalogue + hub links + workflow states (read path still flag-gated). */
  async catalogue(u: AuthUser) {
    this.assertEnabled();
    this.caps(u, 'read');
    const surfaces = cmsPrincipalSurfaces(u, 'read');
    const scope = cmsScopeFor(u, { need: 'read' });
    return {
      enabled: true,
      contract: 'kiorly.cms-publish.v1',
      pipeline: CMS_PIPELINE,
      states: CMS_WORKFLOW_STATES,
      contentTypes: CMS_CONTENT_TYPES.map((type) => ({
        type,
        templateFields: CMS_TEMPLATES[type],
        defaultSurface: assertSurface(null, type),
        workspace: workspaceForCmsSurface(assertSurface(null, type)),
      })),
      surfaces: CMS_SURFACES.map((surface) => ({
        surface,
        workspace: workspaceForCmsSurface(surface),
        access: {
          read: cmsPrincipalCanAccessSurface(u, surface, 'read'),
          write: cmsPrincipalCanAccessSurface(u, surface, 'write'),
          approve: cmsPrincipalCanAccessSurface(u, surface, 'approve'),
        },
      })),
      pageBuilder: {
        blocks: CMS_PAGE_BLOCKS,
        ops: ['add', 'remove', 'reorder', 'duplicate', 'update'],
        note: 'Constrained blocks only — no arbitrary JS or unsafe HTML. R10-08 editor ops persist via documents/:id/blocks.',
      },
      media: { allowedMime: CMS_MEDIA_ALLOWED_MIME, maxBytes: CMS_MEDIA_MAX_BYTES, clinicalAttachments: false },
      dam: {
        path: '/admin/internal/control-center/cms/dam',
        note: 'R10-09 Digital Asset Management (upload/browse/version/archive). Same flag gate.',
      },
      hub: CMS_HUB_LINKS,
      capabilities: cmsPrincipalCapabilities(u),
      allowedSurfaces: surfaces,
      allowedMarkets: scope.markets,
      surfaceAccess: CMS_SURFACE_ACCESS,
      abac: {
        mode: 'surface+market+assignment',
        note: 'R10-03 assignment-preserving product × market × type × locale × resource ABAC (control-center-cms-scope).',
      },
      note: 'Extends the existing content hub — not a second CMS. Workspace-scoped surfaces with product ABAC (CMS-10) + assignment-preserving market/locale/type ABAC (R10-03). Publish writes staging for the SEO pipeline. Hosted CDN HTML AT06–AT08 remain UNVERIFIED.',
    };
  }

  /**
   * Content ops dashboard counts from CmsContentDocument / CmsPublishStaging (real aggregates only).
   * Never fabricates traffic or engagement metrics. R10-03: counts stay inside assignment tuples
   * (surface × market) — omitted market filter never expands past the seat allow-list.
   */
  async opsSummary(u: AuthUser, q?: { surface?: string; market?: string }) {
    this.assertEnabled();
    this.caps(u, 'read');
    let surfaces = cmsPrincipalSurfaces(u, 'read');
    if (q?.surface) {
      const s = this.assertSurfaceAccess(u, q.surface, 'read');
      surfaces = [s];
    }
    const scope = cmsScopeFor(u, { need: 'read' });
    const markets = resolveCmsMarkets({
      principal: u,
      need: 'read',
      surface: q?.surface ? (String(q.surface).toLowerCase() as CmsSurface) : undefined,
      requestedMarket: q?.market,
    });
    if (!surfaces.length || !markets.length || !scope.tuples.length) {
      return {
        contract: 'kiorly.cms-ops-summary.v1',
        surfaces: surfaces.length && markets.length ? surfaces : [],
        markets: markets.length ? markets : [],
        byStatus: {} as Record<string, number>,
        bySurface: {} as Record<string, number>,
        byMarket: {} as Record<string, number>,
        stagingLive: 0,
        documents: 0,
        pipeline: CMS_PIPELINE,
        note: 'No CMS surfaces/markets readable for this principal — counts are empty, not estimated.',
      };
    }
    const scopeWhere = cmsDocumentScopeWhere(scope, q?.surface ? { surface: String(q.surface).toLowerCase() as CmsSurface } : {});
    const where = {
      AND: [
        scopeWhere,
        { surface: { in: surfaces } },
        { market: { in: markets } },
      ],
    };
    const [grouped, stagingLive, documents] = await Promise.all([
      this.prisma.cmsContentDocument.groupBy({ by: ['status', 'surface', 'market'], where, _count: { _all: true } }),
      this.prisma.cmsPublishStaging.count({
        where: {
          AND: [
            scopeWhere,
            { surface: { in: surfaces } },
            { market: { in: markets } },
            { OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }] },
          ],
        },
      }),
      this.prisma.cmsContentDocument.count({ where }),
    ]);
    const byStatus: Record<string, number> = {};
    const bySurface: Record<string, number> = {};
    const byMarket: Record<string, number> = {};
    for (const row of grouped) {
      byStatus[row.status] = (byStatus[row.status] ?? 0) + row._count._all;
      bySurface[row.surface] = (bySurface[row.surface] ?? 0) + row._count._all;
      byMarket[row.market] = (byMarket[row.market] ?? 0) + row._count._all;
    }
    return {
      contract: 'kiorly.cms-ops-summary.v1',
      surfaces,
      markets,
      workspaces: surfaces.map((s) => ({ surface: s, workspace: workspaceForCmsSurface(s) })),
      byStatus,
      bySurface,
      byMarket,
      stagingLive,
      documents,
      pipeline: CMS_PIPELINE,
      note: 'Counts from CmsContentDocument / CmsPublishStaging only — no fabricated traffic. Scoped by assignment-preserving surface×market tuples (R10-03).',
    };
  }

  /** Validate media metadata for the CMS media library (MIME/size; clinical attachments refused). */
  async validateMedia(u: AuthUser, body: Record<string, unknown>) {
    this.assertEnabled();
    this.caps(u, 'write');
    const result = validateCmsMediaMeta(body);
    if (!result.ok) throw unprocessable('CMS_MEDIA_INVALID', 'media failed CMS library validation', { issues: result.issues });
    return { ok: true, mimeType: result.mimeType, byteSize: result.byteSize, filename: result.filename };
  }

  /** Validate constrained page-builder blocks without persisting. */
  async validateBlocks(u: AuthUser, body: { blocks?: unknown }) {
    this.assertEnabled();
    this.caps(u, 'write');
    const result = validatePageBlocks(body?.blocks);
    if (!result.ok) throw unprocessable('CMS_BLOCKS_INVALID', 'page-builder blocks failed constrained validation', { issues: result.issues });
    return { ok: true, blocks: result.blocks };
  }

  /**
   * R10-08: apply add/remove/reorder/duplicate/update block ops and save the draft revision.
   * Writes real CmsContentVersion payload (blocks) — same path as PATCH documents/:id.
   */
  async applyBlocks(u: AuthUser, id: string, body: { ops?: unknown; reason?: unknown }) {
    this.assertEnabled();
    this.caps(u, 'write');
    assertControlCenterCapability('adminWrites');
    const doc = await this.mustDoc(id);
    this.assertSurfaceAccess(u, doc.surface, 'write');
    if (!isEditableStatus(doc.status as CmsWorkflowState)) {
      throw conflict('NOT_EDITABLE', `document status ${doc.status} cannot be edited; withdraw or rollback to a draft`, { status: doc.status });
    }
    if (!['MARKETPLACE_PAGE', 'BUSINESS_PAGE', 'VERTICAL_PAGE', 'COUNTRY_PAGE'].includes(doc.type)) {
      throw unprocessable('BLOCKS_NOT_ALLOWED', `page-builder blocks are not allowed on content type ${doc.type}`);
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    if (reason.length < 3) throw badRequest('REASON_REQUIRED', 'say why (at least 3 characters)');
    const cur = await this.prisma.cmsContentVersion.findFirst({
      where: { documentId: id, version: doc.currentVersion },
    }) as VerRow | null;
    if (!cur || !isEditableStatus(cur.status as CmsWorkflowState)) throw conflict('VERSION_NOT_EDITABLE', 'current version is not editable');
    const prev = (cur.payload && typeof cur.payload === 'object' ? cur.payload : { locales: {} }) as CmsDocumentPayload;
    const applied = applyPageBlockOps(prev.blocks ?? [], body.ops);
    if (!applied.ok) throw unprocessable('CMS_BLOCKS_INVALID', 'page-builder block ops failed', { issues: applied.issues });
    const nextPayload: CmsDocumentPayload = {
      locales: prev.locales ?? {},
      ...(applied.blocks.length ? { blocks: applied.blocks } : {}),
    };
    const validated = validateCmsPayload(doc.type as CmsContentType, nextPayload);
    if (!validated.ok) throw unprocessable('CMS_PAYLOAD_INVALID', 'payload failed constrained template validation', { issues: validated.issues });
    const checksum = createHash('sha256').update(stableJson(validated.payload)).digest('hex');
    const [updatedDoc] = await this.prisma.$transaction([
      this.prisma.cmsContentDocument.update({ where: { id }, data: { status: 'DRAFT', updatedBy: u.sub } }),
      this.prisma.cmsContentVersion.update({
        where: { id: cur.id },
        data: { status: 'DRAFT', payload: validated.payload as never, checksum, reason, decidedBy: null, decidedAt: null, decisionNote: null },
      }),
    ]);
    await this.audit(u, 'blocks', id, { version: doc.currentVersion, checksum, ops: Array.isArray(body.ops) ? body.ops.length : 0 });
    return {
      document: this.viewDoc(updatedDoc as DocRow),
      version: doc.currentVersion,
      checksum,
      blocks: validated.payload.blocks ?? [],
    };
  }

  /** Alias for rollback — restore a prior version into a new draft revision (history preserved). */
  async restore(u: AuthUser, id: string, body: { version?: unknown; reason?: unknown }) {
    return this.rollback(u, id, body);
  }

  async list(u: AuthUser, q: { type?: string; status?: string; surface?: string; market?: string; take?: string }) {
    this.assertEnabled();
    this.caps(u, 'read');
    const take = Math.min(200, Math.max(1, Number.parseInt(q.take ?? '50', 10) || 50));
    const readable = cmsPrincipalSurfaces(u, 'read');
    const scope = cmsScopeFor(u, { need: 'read' });
    const markets = resolveCmsMarkets({
      principal: u,
      need: 'read',
      surface: q.surface ? (String(q.surface).toLowerCase() as CmsSurface) : undefined,
      requestedMarket: q.market,
    });
    // Out-of-scope requested market ⇒ empty list (fail closed; never unrestricted).
    if (!readable.length || !markets.length || !scope.tuples.length) {
      return { items: [], take, surfaces: readable, markets: [] };
    }
    let contentType: string | undefined;
    if (q.type) {
      try { contentType = assertContentType(q.type); }
      catch (e) { const err = e as { code?: string; message?: string }; throw badRequest(err.code ?? 'INVALID_TYPE', err.message ?? 'invalid type'); }
    }
    const surface = q.surface ? this.assertSurfaceAccess(u, q.surface, 'read') : undefined;
    const scopeWhere = cmsDocumentScopeWhere(scope, { surface, contentType });
    const and: Record<string, unknown>[] = [
      scopeWhere,
      { surface: surface ?? { in: readable } },
      { market: { in: markets } },
    ];
    if (contentType) and.push({ type: contentType });
    if (q.status) and.push({ status: String(q.status).toUpperCase() });
    const rows = await this.prisma.cmsContentDocument.findMany({
      where: { AND: and },
      orderBy: { updatedAt: 'desc' },
      take,
    }) as DocRow[];
    return { items: rows.map((r) => this.viewDoc(r)), take, surfaces: readable, markets };
  }

  async get(u: AuthUser, id: string) {
    this.assertEnabled();
    this.caps(u, 'read');
    const doc = await this.mustDoc(id);
    const versions = await this.prisma.cmsContentVersion.findMany({
      where: { documentId: id }, orderBy: { version: 'desc' }, take: 50,
    }) as VerRow[];
    const locales = versions.length ? this.localesOfPayload(versions[0]?.payload) : [];
    this.assertCmsDocAccess(u, doc, 'read', locales);
    const staging = await this.prisma.cmsPublishStaging.findMany({ where: { documentId: id }, orderBy: { publishedAt: 'desc' }, take: 20 });
    return {
      document: this.viewDoc(doc),
      versions: versions.map((v) => this.viewVer(v, true)),
      staging: staging.map((s) => ({
        id: s.id, locale: s.locale, version: s.version, checksum: s.checksum, contentKey: s.contentKey,
        publishedAt: s.publishedAt.toISOString(), expiresAt: s.expiresAt?.toISOString() ?? null, verifiedAt: s.verifiedAt?.toISOString() ?? null,
      })),
    };
  }

  async create(u: AuthUser, body: Record<string, unknown>) {
    this.assertEnabled();
    this.caps(u, 'write');
    assertControlCenterCapability('adminWrites');
    const { type, slug, surface, market } = this.parseTypeSlug(body);
    const validated = validateCmsPayload(type, body.payload);
    if (!validated.ok) throw unprocessable('CMS_PAYLOAD_INVALID', 'payload failed constrained template validation', { issues: validated.issues });
    this.assertCmsDocAccess(u, { surface, market, type }, 'write', this.localesOfPayload(validated.payload));
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    if (reason.length < 3) throw badRequest('REASON_REQUIRED', 'say why (at least 3 characters)');
    const checksum = createHash('sha256').update(stableJson(validated.payload)).digest('hex');
    const exists = await this.prisma.cmsContentDocument.findUnique({ where: { type_slug_market: { type, slug, market } } });
    if (exists) throw conflict('DOCUMENT_EXISTS', 'a document with this type/slug/market already exists', { id: exists.id });
    const docId = newId('cmsd');
    const verId = newId('cmsv');
    const doc = await this.prisma.$transaction(async (tx) => {
      const d = await tx.cmsContentDocument.create({
        data: {
          id: docId, type, slug, surface, market, status: 'DRAFT', currentVersion: 1, createdBy: u.sub, updatedBy: u.sub,
        },
      });
      await tx.cmsContentVersion.create({
        data: {
          id: verId, documentId: docId, version: 1, status: 'DRAFT', payload: validated.payload as never,
          checksum, createdBy: u.sub, reason,
        },
      });
      return d;
    });
    await this.audit(u, 'create', docId, { type, slug, market, version: 1, checksum });
    return { document: this.viewDoc(doc as DocRow), version: 1 };
  }

  async edit(u: AuthUser, id: string, body: Record<string, unknown>) {
    this.assertEnabled();
    this.caps(u, 'write');
    assertControlCenterCapability('adminWrites');
    const doc = await this.mustDoc(id);
    if (!isEditableStatus(doc.status as CmsWorkflowState)) {
      throw conflict('NOT_EDITABLE', `document status ${doc.status} cannot be edited; withdraw or rollback to a draft`, { status: doc.status });
    }
    const reason = typeof body.reason === 'string' ? body.reason.trim().slice(0, 500) : '';
    if (reason.length < 3) throw badRequest('REASON_REQUIRED', 'say why (at least 3 characters)');
    const validated = validateCmsPayload(doc.type as CmsContentType, body.payload);
    if (!validated.ok) throw unprocessable('CMS_PAYLOAD_INVALID', 'payload failed constrained template validation', { issues: validated.issues });
    this.assertCmsDocAccess(u, doc, 'write', this.localesOfPayload(validated.payload));
    const checksum = createHash('sha256').update(stableJson(validated.payload)).digest('hex');
    // Preserve draft: overwrite current DRAFT/REJECTED version payload in place (history of prior published versions untouched).
    const cur = await this.prisma.cmsContentVersion.findFirst({
      where: { documentId: id, version: doc.currentVersion },
    }) as VerRow | null;
    if (!cur || !isEditableStatus(cur.status as CmsWorkflowState)) throw conflict('VERSION_NOT_EDITABLE', 'current version is not editable');
    const [updatedDoc] = await this.prisma.$transaction([
      this.prisma.cmsContentDocument.update({ where: { id }, data: { status: 'DRAFT', updatedBy: u.sub } }),
      this.prisma.cmsContentVersion.update({
        where: { id: cur.id },
        data: { status: 'DRAFT', payload: validated.payload as never, checksum, reason, decidedBy: null, decidedAt: null, decisionNote: null },
      }),
    ]);
    await this.audit(u, 'edit', id, { version: doc.currentVersion, checksum });
    return { document: this.viewDoc(updatedDoc as DocRow), version: doc.currentVersion, checksum };
  }

  async validate(u: AuthUser, id: string) {
    return this.advance(u, id, 'validate', 'write', async (doc, ver) => {
      const validated = validateCmsPayload(doc.type as CmsContentType, ver.payload);
      if (!validated.ok) throw unprocessable('CMS_PAYLOAD_INVALID', 'payload failed validation', { issues: validated.issues });
      return { validatedAt: new Date(), payload: validated.payload as never, checksum: createHash('sha256').update(stableJson(validated.payload)).digest('hex') };
    });
  }

  async preview(u: AuthUser, id: string) {
    return this.advance(u, id, 'preview', 'write', async () => {
      const token = createHash('sha256').update(`${id}|${Date.now()}|${u.sub}`).digest('hex').slice(0, 32);
      return { previewedAt: new Date(), previewToken: token };
    });
  }

  async submit(u: AuthUser, id: string) {
    return this.advance(u, id, 'submit', 'write');
  }

  async approve(u: AuthUser, id: string, body?: { note?: unknown }) {
    return this.advance(u, id, 'approve', 'approve', async (doc, ver) => {
      if (ver.createdBy === u.sub) throw forbidden('MAKER_CANNOT_DECIDE', 'a different person must approve this version (maker-checker)');
      return { decidedBy: u.sub, decidedAt: new Date(), decisionNote: typeof body?.note === 'string' ? body.note.trim().slice(0, 500) || null : null };
    });
  }

  async reject(u: AuthUser, id: string, body?: { note?: unknown }) {
    const note = typeof body?.note === 'string' ? body.note.trim() : '';
    if (note.length < 3) throw badRequest('NOTE_REQUIRED', 'rejection note required (at least 3 characters)');
    return this.advance(u, id, 'reject', 'approve', async (_doc, ver) => {
      if (ver.createdBy === u.sub) throw forbidden('MAKER_CANNOT_DECIDE', 'a different person must reject this version (maker-checker)');
      return { decidedBy: u.sub, decidedAt: new Date(), decisionNote: note.slice(0, 500) };
    });
  }

  async schedule(u: AuthUser, id: string, body: { publishAt?: unknown; expiresAt?: unknown }) {
    const publishAt = this.parseIso(body.publishAt, 'publishAt');
    if (publishAt.getTime() <= Date.now()) throw badRequest('PUBLISH_AT_FUTURE', 'publishAt must be in the future');
    const expiresAt = body.expiresAt != null && body.expiresAt !== '' ? this.parseIso(body.expiresAt, 'expiresAt') : null;
    if (expiresAt && expiresAt.getTime() <= publishAt.getTime()) throw badRequest('EXPIRES_AFTER_PUBLISH', 'expiresAt must be after publishAt');
    return this.advance(u, id, 'schedule', 'write', async () => ({
      scheduledPublishAt: publishAt, expiresAt,
    }), { scheduledPublishAt: publishAt, expiresAt });
  }

  async publish(u: AuthUser, id: string) {
    this.assertEnabled();
    this.caps(u, 'approve');
    assertControlCenterCapability('adminWrites');
    const doc = await this.mustDoc(id);
    const ver = await this.currentVer(doc);
    this.assertCmsDocAccess(u, doc, 'approve', this.localesOfPayload(ver.payload));
    const tr = canTransition(ver.status as CmsWorkflowState, 'publish');
    if (!tr) throw conflict('INVALID_TRANSITION', `cannot publish from ${ver.status}`, { status: ver.status });
    if (ver.status === 'SCHEDULED' && ver.scheduledPublishAt && ver.scheduledPublishAt.getTime() > Date.now()) {
      throw conflict('NOT_DUE', 'scheduled publish time has not been reached', { scheduledPublishAt: ver.scheduledPublishAt.toISOString() });
    }
    const now = new Date();
    const payload = ver.payload as CmsDocumentPayload;
    const locales = Object.keys(payload.locales ?? {}) as Array<'en' | 'ar'>;
    await this.prisma.$transaction(async (tx) => {
      await tx.cmsContentVersion.update({ where: { id: ver.id }, data: { status: 'PUBLISHED', publishedAt: now, decidedBy: u.sub, decidedAt: now } });
      await tx.cmsContentDocument.update({
        where: { id },
        data: {
          status: 'PUBLISHED', publishedVersion: ver.version, updatedBy: u.sub,
          scheduledPublishAt: ver.scheduledPublishAt, expiresAt: ver.expiresAt,
        },
      });
      for (const locale of locales) {
        const contentKey = `${doc.surface}/${doc.type.toLowerCase()}/${doc.market}/${doc.slug}/${locale}`;
        // Staging payload = locale fields + shared page-builder blocks so the public renderer can consume them.
        const localePayload = {
          ...(payload.locales[locale] ?? {}),
          ...(payload.blocks?.length ? { blocks: payload.blocks } : {}),
        };
        const checksum = createHash('sha256').update(stableJson(localePayload)).digest('hex');
        await tx.cmsPublishStaging.upsert({
          where: { contentKey },
          create: {
            id: newId('cmss'), documentId: id, version: ver.version, contentKey, locale, surface: doc.surface,
            type: doc.type, market: doc.market, slug: doc.slug, payload: localePayload as never, checksum,
            publishedAt: now, expiresAt: ver.expiresAt, publishedBy: u.sub,
          },
          update: {
            version: ver.version, payload: localePayload as never, checksum, publishedAt: now,
            expiresAt: ver.expiresAt, publishedBy: u.sub, verifiedAt: null, verifiedBy: null,
          },
        });
      }
    });
    await this.audit(u, 'publish', id, { version: ver.version, locales, stagingKeys: locales.length });
    return this.get(u, id);
  }

  async verify(u: AuthUser, id: string) {
    this.assertEnabled();
    this.caps(u, 'approve');
    assertControlCenterCapability('adminWrites');
    const doc = await this.mustDoc(id);
    const ver = await this.currentVer(doc);
    this.assertCmsDocAccess(u, doc, 'approve', this.localesOfPayload(ver.payload));
    const tr = canTransition(ver.status as CmsWorkflowState, 'verify');
    if (!tr) throw conflict('INVALID_TRANSITION', `cannot verify from ${ver.status}`, { status: ver.status });
    const now = new Date();
    const staging = await this.prisma.cmsPublishStaging.findMany({ where: { documentId: id, version: ver.version } });
    if (!staging.length) throw conflict('STAGING_MISSING', 'no publish staging rows for this version — publish first');
    await this.prisma.$transaction([
      this.prisma.cmsContentVersion.update({ where: { id: ver.id }, data: { status: 'VERIFIED', verifiedAt: now } }),
      this.prisma.cmsContentDocument.update({ where: { id }, data: { status: 'VERIFIED', updatedBy: u.sub } }),
      this.prisma.cmsPublishStaging.updateMany({ where: { documentId: id, version: ver.version }, data: { verifiedAt: now, verifiedBy: u.sub } }),
    ]);
    await this.audit(u, 'verify', id, { version: ver.version, staging: staging.length });
    return this.get(u, id);
  }

  async withdraw(u: AuthUser, id: string, body?: { reason?: unknown }) {
    const reason = typeof body?.reason === 'string' ? body.reason.trim() : '';
    if (reason.length < 3) throw badRequest('REASON_REQUIRED', 'withdraw reason required');
    return this.advance(u, id, 'withdraw', 'write', async () => ({ decisionNote: reason.slice(0, 500), decidedBy: u.sub, decidedAt: new Date() }));
  }

  /** Rollback: new draft version cloned from an older published/verified version; current published staging restored on subsequent publish. */
  async rollback(u: AuthUser, id: string, body: { version?: unknown; reason?: unknown }) {
    this.assertEnabled();
    this.caps(u, 'approve');
    assertControlCenterCapability('adminWrites');
    const doc = await this.mustDoc(id);
    this.assertCmsDocAccess(u, doc, 'approve');
    const targetVer = Number(body.version);
    if (!Number.isInteger(targetVer) || targetVer < 1) throw badRequest('VERSION_REQUIRED', 'version must be a positive integer');
    const old = await this.prisma.cmsContentVersion.findFirst({
      where: { documentId: id, version: targetVer, status: { in: ['PUBLISHED', 'VERIFIED', 'SUPERSEDED', 'APPROVED'] } },
    }) as VerRow | null;
    if (!old) throw notFound('VERSION_NOT_FOUND', 'no such rollback source version');
    const reason = `rollback to v${targetVer}${typeof body.reason === 'string' && body.reason.trim() ? `: ${body.reason.trim()}` : ''}`;
    if (reason.length > 500) throw badRequest('REASON_TOO_LONG', 'reason too long');
    const nextVersion = doc.currentVersion + 1;
    const verId = newId('cmsv');
    const checksum = old.checksum;
    await this.prisma.$transaction(async (tx) => {
      await tx.cmsContentVersion.updateMany({
        where: { documentId: id, status: { in: ['DRAFT', 'VALIDATED', 'PREVIEWED', 'IN_REVIEW', 'APPROVED', 'SCHEDULED', 'PUBLISHED', 'VERIFIED'] } },
        data: { status: 'SUPERSEDED' },
      });
      await tx.cmsContentVersion.create({
        data: {
          id: verId, documentId: id, version: nextVersion, status: 'DRAFT', payload: old.payload as never,
          checksum, createdBy: u.sub, reason, rolledBackFromVersion: targetVer,
        },
      });
      await tx.cmsContentDocument.update({
        where: { id },
        data: { status: 'DRAFT', currentVersion: nextVersion, updatedBy: u.sub, scheduledPublishAt: null },
      });
    });
    await this.audit(u, 'rollback', id, { fromVersion: targetVer, toVersion: nextVersion, checksum });
    return this.get(u, id);
  }

  async history(u: AuthUser, id: string) {
    this.assertEnabled();
    this.caps(u, 'read');
    const doc = await this.mustDoc(id);
    this.assertCmsDocAccess(u, doc, 'read');
    const versions = await this.prisma.cmsContentVersion.findMany({
      where: { documentId: id }, orderBy: { version: 'desc' }, take: 100,
    }) as VerRow[];
    return { documentId: id, versions: versions.map((v) => this.viewVer(v, true)) };
  }

  async compare(u: AuthUser, id: string, q: { a?: string; b?: string }) {
    this.assertEnabled();
    this.caps(u, 'read');
    const doc = await this.mustDoc(id);
    this.assertCmsDocAccess(u, doc, 'read');
    const va = Number(q.a); const vb = Number(q.b);
    if (!Number.isInteger(va) || !Number.isInteger(vb)) throw badRequest('VERSIONS_REQUIRED', 'query a and b must be version numbers');
    const [a, b] = await Promise.all([
      this.prisma.cmsContentVersion.findFirst({ where: { documentId: id, version: va } }),
      this.prisma.cmsContentVersion.findFirst({ where: { documentId: id, version: vb } }),
    ]) as [VerRow | null, VerRow | null];
    if (!a || !b) throw notFound('VERSION_NOT_FOUND', 'one or both versions not found');
    return {
      documentId: id, a: this.viewVer(a, true), b: this.viewVer(b, true),
      diffs: comparePayloads(a.payload as CmsDocumentPayload, b.payload as CmsDocumentPayload),
    };
  }

  /** Public/staging read used by SEO pipeline (still flag-gated for activation safety). */
  async staging(u: AuthUser, q: { surface?: string; market?: string; type?: string; take?: string }) {
    this.assertEnabled();
    this.caps(u, 'read');
    const take = Math.min(500, Math.max(1, Number.parseInt(q.take ?? '100', 10) || 100));
    const readable = cmsPrincipalSurfaces(u, 'read');
    const scope = cmsScopeFor(u, { need: 'read' });
    const markets = resolveCmsMarkets({
      principal: u,
      need: 'read',
      surface: q.surface ? (String(q.surface).toLowerCase() as CmsSurface) : undefined,
      requestedMarket: q.market,
    });
    if (!readable.length || !markets.length || !scope.tuples.length) {
      return { contract: 'kiorly.cms-publish-staging.v1', items: [], markets: [] };
    }
    let contentType: string | undefined;
    if (q.type) {
      try { contentType = assertContentType(q.type); }
      catch (e) { const err = e as { code?: string; message?: string }; throw badRequest(err.code ?? 'INVALID_TYPE', err.message ?? 'invalid type'); }
    }
    const surface = q.surface ? this.assertSurfaceAccess(u, q.surface, 'read') : undefined;
    const scopeWhere = cmsDocumentScopeWhere(scope, { surface, contentType });
    const now = new Date();
    const rows = await this.prisma.cmsPublishStaging.findMany({
      where: {
        AND: [
          scopeWhere,
          { surface: surface ?? { in: readable } },
          { market: { in: markets } },
          ...(contentType ? [{ type: contentType }] : []),
          { OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] },
        ],
      },
      orderBy: { publishedAt: 'desc' }, take,
    });
    return {
      contract: 'kiorly.cms-publish-staging.v1',
      markets,
      items: rows.map((s) => ({
        contentKey: s.contentKey, documentId: s.documentId, version: s.version, locale: s.locale,
        surface: s.surface, type: s.type, market: s.market, slug: s.slug, payload: s.payload,
        checksum: s.checksum, publishedAt: s.publishedAt.toISOString(),
        expiresAt: s.expiresAt?.toISOString() ?? null, verifiedAt: s.verifiedAt?.toISOString() ?? null,
      })),
    };
  }

  /**
   * Automatic scheduled publish tick (CLOSE-024). Idempotent per document version; lease prevents concurrent workers.
   * Does not publish when CONTROL_CENTER_CMS_PUBLISH_ENABLED is off. Test-only render verification when SITE_ENVIRONMENT !== production.
   */
  async runDueScheduledPublishes(instanceId: string, now = new Date()) {
    if (cmsPublishDenial()) return { processed: 0, results: [] as Array<{ documentId: string; outcome: string }> };
    const due = await this.prisma.cmsContentVersion.findMany({
      where: { status: 'SCHEDULED', scheduledPublishAt: { lte: now } },
      include: { document: true },
      take: 10,
      orderBy: { scheduledPublishAt: 'asc' },
    });
    const cdn = createCdnPurgePort(cdnPurgeMode(), {
      distributionId: process.env.SITE_CDN_DISTRIBUTION_ID ?? null,
      region: process.env.SITE_CDN_REGION,
    });
    const results: Array<{ documentId: string; outcome: string }> = [];
    for (const ver of due) {
      const doc = ver.document;
      const key = cmsPublishIdempotencyKey(doc.id, ver.version);
      let run = await this.prisma.cmsPublishRun.upsert({
        where: { idempotencyKey: key },
        create: {
          id: newId('cmsr'),
          documentId: doc.id,
          version: ver.version,
          idempotencyKey: key,
          status: 'QUEUED',
        },
        update: {},
      });
      if (run.status === 'VERIFIED') {
        results.push({ documentId: doc.id, outcome: 'SKIPPED_VERIFIED' });
        continue;
      }
      const leaseExpired = !run.leaseUntil || run.leaseUntil.getTime() <= now.getTime();
      if (run.status === 'PUBLISHING' && !leaseExpired) {
        results.push({ documentId: doc.id, outcome: 'LEASED' });
        continue;
      }
      const claimed = await this.prisma.cmsPublishRun.updateMany({
        where: {
          id: run.id,
          status: { in: ['QUEUED', 'FAILED', 'PUBLISHING', 'STAGED', 'CACHE_PURGED'] },
          OR: [{ leaseUntil: null }, { leaseUntil: { lte: now } }],
        },
        data: {
          status: 'PUBLISHING',
          leaseHolder: instanceId,
          leaseUntil: new Date(now.getTime() + RUN_LEASE_MS),
          lastError: null,
          updatedAt: now,
        },
      });
      if (claimed.count === 0) continue;

      try {
        await this.publish(CMS_SCHEDULER_ACTOR, doc.id);
        run = await this.prisma.cmsPublishRun.update({
          where: { id: run.id },
          data: { status: 'STAGED', updatedAt: now },
        });
        const paths = cmsPurgePathsForDocument({
          surface: doc.surface,
          type: doc.type,
          market: doc.market,
          slug: doc.slug,
        });
        await cdn.purge(paths);
        await this.prisma.cmsPublishRun.update({
          where: { id: run.id },
          data: { status: 'CACHE_PURGED', updatedAt: now },
        });
        if (siteEnvironment() !== 'production') {
          const staging = await this.prisma.cmsPublishStaging.count({ where: { documentId: doc.id, version: ver.version } });
          if (staging < 1) throw new Error('staging_missing_after_publish');
        }
        await this.prisma.cmsPublishRun.update({
          where: { id: run.id },
          data: { status: 'VERIFIED', leaseHolder: null, leaseUntil: null, updatedAt: now },
        });
        results.push({ documentId: doc.id, outcome: 'VERIFIED' });
      } catch (e) {
        const msg = ((e as Error).message ?? 'publish_failed').slice(0, 300);
        await this.prisma.cmsPublishRun.update({
          where: { id: run.id },
          data: {
            status: 'FAILED',
            lastError: msg,
            leaseHolder: null,
            leaseUntil: null,
            updatedAt: now,
          },
        });
        results.push({ documentId: doc.id, outcome: 'FAILED' });
      }
    }
    return { processed: results.length, results };
  }

  // ── internals ────────────────────────────────────────────────────────────────────────────────

  private async advance(
    u: AuthUser,
    id: string,
    action: string,
    need: keyof CmsCapabilities,
    extra?: (doc: DocRow, ver: VerRow) => Promise<Record<string, unknown>>,
    docExtra?: Record<string, unknown>,
  ) {
    this.assertEnabled();
    this.caps(u, need);
    assertControlCenterCapability('adminWrites');
    const doc = await this.mustDoc(id);
    const ver = await this.currentVer(doc);
    this.assertCmsDocAccess(u, doc, need, this.localesOfPayload(ver.payload));
    const tr = canTransition(ver.status as CmsWorkflowState, action);
    if (!tr) throw conflict('INVALID_TRANSITION', `cannot ${action} from ${ver.status}`, { status: ver.status, action });
    const patch = extra ? await extra(doc, ver) : {};
    await this.prisma.$transaction([
      this.prisma.cmsContentVersion.update({ where: { id: ver.id }, data: { status: tr.to, ...patch } }),
      this.prisma.cmsContentDocument.update({ where: { id }, data: { status: tr.to, updatedBy: u.sub, ...docExtra } }),
    ]);
    await this.audit(u, action, id, { version: ver.version, from: ver.status, to: tr.to });
    return this.get(u, id);
  }

  private async mustDoc(id: string): Promise<DocRow> {
    const d = await this.prisma.cmsContentDocument.findUnique({ where: { id } }) as DocRow | null;
    if (!d) throw notFound('DOCUMENT_NOT_FOUND', 'no such CMS document');
    return d;
  }

  private async currentVer(doc: DocRow): Promise<VerRow> {
    const v = await this.prisma.cmsContentVersion.findFirst({
      where: { documentId: doc.id, version: doc.currentVersion },
    }) as VerRow | null;
    if (!v) throw notFound('VERSION_NOT_FOUND', 'current version missing');
    return v;
  }

  private parseIso(v: unknown, field: string): Date {
    if (typeof v !== 'string' || !v.trim()) throw badRequest('DATETIME_REQUIRED', `${field} is required (ISO-8601)`);
    const d = new Date(v);
    if (Number.isNaN(d.getTime())) throw badRequest('DATETIME_INVALID', `${field} must be a valid ISO-8601 datetime`);
    return d;
  }
}
