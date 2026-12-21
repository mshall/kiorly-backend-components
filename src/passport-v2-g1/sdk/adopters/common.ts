import type { Handler, ProductAdapter, Capability, IntegrationDescriptor } from '../adapter';
import { PassportSdkError } from '../errors';
import type { OperationId } from '../operations';
import { OPERATION_IDS } from '../operations';
import { SandboxPassportPort } from '../sandbox/passport-port';
import { CONTRACT_VERSION } from '../version';

export interface LocalPatient { localRecordNo: string; subjectRef?: string; displayName: string; phone?: string; anonymous?: boolean }
/** What a product implements over ITS OWN storage. Everything Passport-wide (links, consent, QR, conflicts) goes through the shared port. */
export interface LocalProductPort {
  readonly namespace: string;
  search(orgRef: string, identifier: Record<string, unknown>, o: { anonymousAllowed: boolean }): LocalPatient[];
  register(orgRef: string, input: Record<string, unknown>): LocalPatient;
  /** Fields this product requires for a registration context, beyond the schema. Empty means the minimal set is enough. */
  requiredFor(serviceContext: string, input: Record<string, unknown>): string[];
  referenceKnown(orgRef: string, reference: string): boolean;
  document(orgRef: string, subjectRef: string, documentId: string): { kind: string; clinical: boolean } | null;
  invoiceKnown(orgRef: string, invoiceRef: string): boolean;
  /** Persona that may release a document of a kind. A technician cannot authorise a result outside their role. */
  mayRelease(persona: string, doc: { kind: string; clinical: boolean }): boolean;
}

const str = (v: unknown): string => (typeof v === 'string' ? v : '');
const now = (p: SandboxPassportPort) => p.nowIso();

/** Builds handlers for the operations a product SUPPORTS. Unsupported operations get no handler (the server answers UNSUPPORTED_BY_PRODUCT). */
export function buildHandlers(local: LocalProductPort, pp: SandboxPassportPort, supported: readonly OperationId[]): Partial<Record<OperationId, Handler>> {
  const all: Record<OperationId, Handler> = {
    lookupPatient: async (ctx, i) => {
      const items = local.search(ctx.orgRef, (i.identifier ?? {}) as Record<string, unknown>, { anonymousAllowed: i.anonymousAllowed === true }).map((p) => ({ id: p.localRecordNo, subjectRef: p.subjectRef ?? null, displayName: p.displayName, anonymous: !!p.anonymous }));
      const lim = typeof i.limit === 'number' ? i.limit : 20; const start = i.cursor ? Number(Buffer.from(String(i.cursor), 'base64url').toString()) : 0;
      if (!Number.isFinite(start) || start < 0) throw new PassportSdkError('VALIDATION_FAILED', { message: 'Invalid cursor' });
      const page = items.slice(start, start + lim);
      return { items: page, ...(start + lim < items.length ? { nextCursor: Buffer.from(String(start + lim)).toString('base64url') } : {}) };
    },
    registerPatient: async (ctx, i) => {
      const missing = local.requiredFor(str(i.serviceContext), i);
      if (missing.length) throw new PassportSdkError('VALIDATION_FAILED', { details: missing.map((m) => ({ path: m, rule: `required for ${str(i.serviceContext)}` })) });
      const dup = local.search(ctx.orgRef, { phone: i.phone }, { anonymousAllowed: false });
      if (i.phone && dup.length && !i.anonymous) throw new PassportSdkError('IDENTITY_CONFLICT', { details: { candidates: dup.length } });
      const p = local.register(ctx.orgRef, i);
      const subjectRef = p.subjectRef ?? `sub_${p.localRecordNo}`; pp.ensureSubject(subjectRef);
      return { id: p.localRecordNo, status: i.assurance === 'SUBSTANTIAL' ? 'REGISTERED' : 'PENDING_VERIFICATION', updatedAt: now(pp), subjectRef };
    },
    scanQr: async (ctx, i) => { const q = pp.scan(ctx.orgRef, str(i.code), i.expectedKind as string | undefined); return { kind: q.kind, challengeId: q.id, redeemable: true }; },
    linkPatient: async (ctx, i) => {
      if (i.challengeId) pp.scan(ctx.orgRef, str(i.challengeId));
      const l = pp.link(ctx.orgRef, str(i.subjectRef), str(i.localRecordNo), str(i.assurance));
      if (i.challengeId) pp.qr.get(str(i.challengeId))!.used = true;
      return { id: l.id, status: l.status, updatedAt: now(pp), subjectRef: l.subjectRef };
    },
    invitePatient: async (ctx, i) => {
      pp.requireLinked(ctx.orgRef, str(i.subjectRef));
      const inv = { id: pp.id('inv'), orgRef: ctx.orgRef, subjectRef: str(i.subjectRef), channel: str(i.channel), status: 'QUEUED' }; pp.invitations.push(inv);
      pp.sink.push({ kind: 'invitation', orgRef: ctx.orgRef, subjectRef: inv.subjectRef });
      return { id: inv.id, status: inv.status, updatedAt: now(pp) };
    },
    requestConsent: async (ctx, i) => { const r = pp.requestConsent(ctx.orgRef, str(i.subjectRef), str(i.purpose), i.scopes as string[]); return { id: r.id, status: r.status, updatedAt: now(pp) }; },
    requestDocument: async (ctx, i) => {
      pp.requireLinked(ctx.orgRef, str(i.subjectRef));
      const st = pp.grantState(ctx.orgRef, str(i.subjectRef), 'DOCUMENTS');
      return { id: pp.id('drq'), status: st === 'ALLOW' ? 'REQUESTED' : 'AWAITING_CONSENT', updatedAt: now(pp) };
    },
    releaseDocument: async (ctx, i) => {
      pp.requireLinked(ctx.orgRef, str(i.subjectRef));
      const d = local.document(ctx.orgRef, str(i.subjectRef), str(i.documentId)); if (!d) throw new PassportSdkError('NOT_FOUND');
      if (!local.mayRelease(ctx.persona, d)) throw new PassportSdkError('FORBIDDEN');
      if (i.recipient !== 'PATIENT') { const g = pp.grantState(ctx.orgRef, str(i.subjectRef), d.kind.includes('RESULT') || d.kind.includes('REPORT') ? 'RESULTS' : 'DOCUMENTS'); if (g === 'NO_GRANT') throw new PassportSdkError('CONSENT_REQUIRED'); if (g === 'REVOKED') throw new PassportSdkError('CONSENT_REVOKED'); }
      return { id: pp.id('rel'), status: 'RELEASED', updatedAt: now(pp), documentId: str(i.documentId), recipient: str(i.recipient) };
    },
    verifyIdentity: async (ctx, i) => {
      pp.requireLinked(ctx.orgRef, str(i.subjectRef));
      const status = i.method === 'PATIENT_DEVICE_CHALLENGE' ? (i.challengeId ? 'VERIFIED' : 'CHALLENGED') : i.method === 'DOCUMENT_REVIEW' ? 'PENDING_REVIEW' : 'PENDING_REVIEW';
      const v = { id: pp.id('ver'), orgRef: ctx.orgRef, subjectRef: str(i.subjectRef), status }; pp.verifications.set(v.id, v);
      return { id: v.id, status, updatedAt: now(pp) };
    },
    getFamilyContext: async (ctx, i) => { pp.requireLinked(ctx.orgRef, str(i.subjectRef)); return { actingFor: str(i.subjectRef), contextEpoch: pp.epoch(str(i.subjectRef)), scopes: ['APPOINTMENTS', 'PAYMENTS'] }; },
    recordArrival: async (ctx, i) => {
      pp.requireLinked(ctx.orgRef, str(i.subjectRef));
      if (!local.referenceKnown(ctx.orgRef, str(i.reference))) throw new PassportSdkError('NOT_FOUND');
      const k = `arr|${ctx.orgRef}|${ctx.branchRef}|${i.reference}`; const seen = arrivals.get(pp);
      const dup = seen?.has(k); (arrivals.get(pp) ?? arrivals.set(pp, new Set()).get(pp)!).add(k);
      return { id: pp.id('arv'), status: dup ? 'ALREADY_ARRIVED' : 'ARRIVED', updatedAt: now(pp), reference: str(i.reference) };
    },
    requestPayment: async (ctx, i) => {
      pp.requireLinked(ctx.orgRef, str(i.subjectRef));
      if (!local.invoiceKnown(ctx.orgRef, str(i.invoiceRef))) throw new PassportSdkError('NOT_FOUND');
      const k = `pay|${ctx.orgRef}|${i.invoiceRef}`; const set = payments.get(pp) ?? payments.set(pp, new Map()).get(pp)!;
      const ex = set.get(k); if (ex) return { id: ex, status: 'ALREADY_REQUESTED', updatedAt: now(pp) };
      const id = pp.id('pay'); set.set(k, id); return { id, status: 'REQUESTED', updatedAt: now(pp) };
    },
    launchPortal: async (ctx, i) => {
      pp.requireLinked(ctx.orgRef, str(i.subjectRef));
      const id = pp.id('lch'); pp.sink.push({ kind: 'portal', orgRef: ctx.orgRef, subjectRef: str(i.subjectRef) });
      return { launchId: id, url: `https://portal.sandbox.invalid/l/${id}`, expiresAt: new Date(Date.parse(now(pp)) + 120_000).toISOString() };
    },
    resolveIdentityConflict: async (ctx, i) => {
      const c = pp.conflicts.get(str(i.conflictId)); if (!c || c.orgRef !== ctx.orgRef) throw new PassportSdkError('NOT_FOUND');
      if (c.openedBy === ctx.actorId) { c.status = 'ESCALATED'; return { id: c.id, status: 'ESCALATED', updatedAt: now(pp), conflictId: c.id, decision: str(i.decision) }; }
      c.status = 'RESOLVED'; return { id: c.id, status: 'RESOLVED', updatedAt: now(pp), conflictId: c.id, decision: str(i.decision) };
    },
  };
  return Object.fromEntries(supported.map((o) => [o, all[o]])) as Partial<Record<OperationId, Handler>>;
}
const arrivals = new WeakMap<SandboxPassportPort, Set<string>>();
const payments = new WeakMap<SandboxPassportPort, Map<string, string>>();

export const REVIEW_DATE = '2026-12-18';
export const excluded = (reason: string, evidence: string): Capability => ({ supported: false, reason, evidence, reviewedBy: 'REVIEW_PENDING:product-owner', reviewedAt: REVIEW_DATE });
export function capabilities(unsupported: Partial<Record<OperationId, Capability>> = {}): Record<OperationId, Capability> {
  return Object.fromEntries(OPERATION_IDS.map((o) => [o, unsupported[o] ?? { supported: true }])) as Record<OperationId, Capability>;
}
export const supportedOf = (c: Record<OperationId, Capability>): OperationId[] => OPERATION_IDS.filter((o) => c[o].supported);

export function integrationAll(owner: string, evidence: string, overrides: Partial<IntegrationDescriptor> = {}): IntegrationDescriptor {
  const e = (cap: string) => ({ status: 'IMPLEMENTED' as const, evidence: `${evidence}#${cap}`, owner });
  return { globalIdentity: e('globalIdentity'), registration: e('registration'), localLinking: e('localLinking'), consent: e('consent'), portal: e('portal'), messaging: e('messaging'), serviceCatalog: e('serviceCatalog'), marketplaceReadiness: e('marketplaceReadiness'), audit: e('audit'), tenantIsolation: e('tenantIsolation'), languages: e('languages'), guides: e('guides'), endToEnd: e('endToEnd'), ...overrides };
}
export const CONTRACTS = [CONTRACT_VERSION] as const;
export type { ProductAdapter };
