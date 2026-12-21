/**
 * CC-SUP-009 — supplementary Control Center security regression suite (CC-SUP-SEC-001..025).
 *
 * Companion to `control-center-security-regression.unit.spec.ts` (CC-SEC-*). Pins the security properties of already-merged
 * behaviour (R-11 free-text block #182, R-10 ticket org/tenant ownership #187, R-01×R-09 JIT scrub #184, R-17 migration digest #185,
 * export TTL, audit redaction, clinical deny) against the real helpers and the real ticket service over an in-memory Prisma stand-in.
 *
 * Modes:
 * - `ok`      — green against tip; a regression turns it red.
 * - `failing` — `it.failing`: encodes a required property tip does NOT meet yet. CI stays green while the gap exists; when a fix lands the
 *               case starts failing and must be flipped to `ok` in the same change.
 * - `todo`    — capability not on tip at all (no API to test against).
 *
 * Synthetic principals and values only — no PHI, no Cognito, no Gate D, no live PSP; LEGACY_BROAD stays at its env default.
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import type { AuthRoleAssignment, AuthUser } from '../common/auth';
import type { ApiError } from '../common/errors';
import type { PrismaService } from '../prisma/prisma.service';
import {
  ADMIN_SEARCH_CATEGORIES,
  adminSearchCategoriesForRoles,
  assertAdminSearchCategory,
  normalizeAdminSearchQuery,
} from '../ops/control-center-admin-search';
import { eventVisibleToCaller, projectAuditEvent, redactAuditMetadata } from '../ops/control-center-audit-center';
import {
  CONTROL_CENTER_CLINICAL_PURPOSES,
  assertAdminPatientResponseHasNoClinical,
  classifyAdminPatientField,
  denyUnrestrictedClinicalAdminRead,
  stripClinicalFieldsFromAdminResponse,
} from '../ops/control-center-clinical-deny';
import { controlCenterCapabilityDenial } from '../ops/control-center-enablement';
import {
  CONTROL_CENTER_EXPORT_TTL_MS,
  buildExportAuditMetadata,
  clearExportArtifactsForTests,
  getExportArtifact,
  issueExportDownloadToken,
  putExportArtifact,
  verifyExportDownloadToken,
} from '../ops/control-center-export-ttl';
import {
  JIT_TTL_MAX_MIN,
  JitGrantCache,
  approvalDecision,
  effectiveJitStatus,
  grantAppliesTo,
  jitNotifyOutboxEvent,
  planJitRequest,
  requestDecision,
  resolveActiveJitRoles,
  type JitActiveGrant,
} from '../ops/control-center-jit';
import {
  MAX_MIGRATION_APPLY_MAPPINGS,
  MIGRATION_APPROVAL_ID_PATTERN,
  computeMigrationMappingsDigest,
  validateMigrationApplyRequest,
  type MigrationApplyMapping,
} from '../ops/control-center-migration';
import { JIT_ALLOW_ROLES } from '../ops/control-center-p12';
import { ControlCenterP12Service } from '../ops/control-center-p12.service';
import { assertPatientLookupRef } from '../ops/control-center-patient-admin';
import {
  assertTicketInScope,
  ownershipIdsFromAssignments,
  parseTicketProductScope,
  supportTicketFreeTextBlocked,
  supportTicketFreeTextWarnings,
  ticketScopeFor,
  ticketScopeWhere,
} from '../ops/control-center-tickets';
import { internalRole } from './internal-roles';
import { zoneReadsOver } from '../prisma/zone-reads.test-support';

const isInternalRole = (role: string): boolean => !!internalRole(role);

type Rec = Record<string, any>;
type Mode = 'ok' | 'failing' | 'todo';

const REGISTRY: Array<{ id: string; mode: Mode }> = [];

function sec(id: string, title: string, mode: Mode, fn?: () => unknown | Promise<unknown>): void {
  REGISTRY.push({ id, mode });
  const name = `${id}: ${title}`;
  if (mode === 'todo' || !fn) it.todo(name);
  else if (mode === 'failing') it.failing(name, fn as () => Promise<void>);
  else it(name, fn as () => Promise<void>);
}

/** Captures `{ status, code }` of the ApiError a service call throws; throws itself when the call resolves. */
async function apiErr(p: Promise<unknown>): Promise<{ status: number; code: string }> {
  try {
    await p;
  } catch (e) {
    const ex = e as ApiError;
    return { status: ex.getStatus(), code: ex.code };
  }
  throw new Error('expected the call to be refused');
}

/** In-memory stand-in for the Prisma delegates `ControlCenterP12Service` touches on the ticket paths. */
function ticketHarness(seed: { orgs?: string[]; tenants?: string[]; tickets?: Rec[] } = {}) {
  const tickets = new Map<string, Rec>((seed.tickets ?? []).map((t) => [t.id, { status: 'OPEN', ...t }]));
  const audits: Rec[] = [];
  let n = 0;
  const prisma = {
    // createTicket selects { id, market } and compares market — seed orgs are EG.
    masterOrganization: {
      findUnique: async ({ where }: Rec) => (seed.orgs?.includes(where.id) ? { id: where.id, market: 'EG' } : null),
    },
    provider: {
      findFirst: async ({ where }: Rec) => (seed.tenants?.includes(where.tenantId) ? { id: `lst_${where.tenantId}` } : null),
      count: async ({ where }: Rec) =>
        seed.tenants?.includes(where.tenantId) && (!where.market || String(where.market).toUpperCase() === 'EG') ? 1 : 0,
    },
    controlCenterSupportTicket: {
      create: async ({ data }: Rec) => {
        const row = { id: `tk_${++n}`, status: 'OPEN', ...data };
        tickets.set(row.id, row);
        return row;
      },
      findUnique: async ({ where }: Rec) => tickets.get(where.id) ?? null,
      update: async ({ where, data }: Rec) => {
        const row = { ...tickets.get(where.id)!, ...data };
        tickets.set(where.id, row);
        return row;
      },
    },
    auditLog: { create: async ({ data }: Rec) => (audits.push(data), data) },
    internalStaffMember: { findFirst: async () => null },
    // patchTicket → recordAssignmentSnapshot uses updateMany (not findUnique).
    opsStaffContact: { findUnique: async () => null, updateMany: async () => ({ count: 0 }) },
  } as unknown as PrismaService;
  return { svc: new ControlCenterP12Service(prisma, zoneReadsOver(prisma)), tickets, audits };
}

const user = (sub: string, roles: string[], assignments?: AuthRoleAssignment[]): AuthUser => ({
  sub,
  roles,
  ...(assignments ? { assignments } : {}),
});

const orgSeat = (orgs: string[], extra: Partial<AuthRoleAssignment> = {}): AuthRoleAssignment => ({
  role: 'support',
  productScope: 'marketplace',
  countries: ['EG'],
  verticals: ['*'],
  organizations: orgs,
  status: 'ACTIVE',
  ...extra,
});

/** Synthetic values that the R-11 heuristics must refuse. */
const SYN_PHONE = '01012345678';
const SYN_INTL = '+201012345678';
const SYN_EMAIL = 'synthetic.person@example.com';

describe('CC-SUP-009 supplementary Control Center security regression (FIXTURE_TESTED)', () => {
  beforeEach(() => clearExportArtifactsForTests());

  // ── R-11 free text (#182) ──────────────────────────────────────────────────────────────────────────────────────────────────────

  sec('CC-SUP-SEC-001', 'phone-shaped and long numeric identifiers are blocked in subject and note', 'ok', () => {
    expect(supportTicketFreeTextBlocked(`Call ${SYN_PHONE}`, null)).toBe(true);
    expect(supportTicketFreeTextBlocked('Callback requested', `reach on ${SYN_INTL}`)).toBe(true);
    expect(supportTicketFreeTextBlocked('National id 29801011234567 attached', null)).toBe(true);
  });

  sec('CC-SUP-SEC-002', 'email addresses are blocked in subject and note (case-insensitive)', 'ok', () => {
    expect(supportTicketFreeTextBlocked(`Reset for ${SYN_EMAIL}`, null)).toBe(true);
    expect(supportTicketFreeTextBlocked('Login issue', SYN_EMAIL.toUpperCase())).toBe(true);
  });

  sec('CC-SUP-SEC-003', 'English clinical wording is blocked (MRN, diagnosis, prescription, lab result, radiology)', 'ok', () => {
    for (const word of ['MRN', 'diagnosis', 'Prescription', 'lab result', 'RADIOLOGY']) {
      expect([word, supportTicketFreeTextBlocked(`Patient asks about ${word}`, null)]).toEqual([word, true]);
    }
  });

  sec('CC-SUP-SEC-004', 'warnings never echo the matched value; benign operational text is not blocked', 'ok', () => {
    const warnings = supportTicketFreeTextWarnings(`Call ${SYN_PHONE}`, `mail ${SYN_EMAIL} re diagnosis`);
    expect(warnings).toHaveLength(3);
    const blob = warnings.join('\n');
    expect(blob).not.toContain(SYN_PHONE);
    expect(blob).not.toContain(SYN_EMAIL);
    expect(supportTicketFreeTextBlocked('Payment failed for booking ref_ab12', 'Retried twice, still pending')).toBe(false);
  });

  sec('CC-SUP-SEC-005', 'Arabic clinical wording is blocked like the English terms (تشخيص / روشته)', 'ok', () => {
    expect(supportTicketFreeTextBlocked('المريض يسأل عن تشخيص', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('مشكلة', 'روشته')).toBe(true);
    for (const text of ['التشخيص مرفق', 'بالروشتة', 'وصفة طبية', 'نتيجة التحليل', 'تـشـخـيـص', 'تَشْخِيص']) {
      expect([text, supportTicketFreeTextBlocked('مشكلة', text)]).toEqual([text, true]);
    }
    expect(supportTicketFreeTextBlocked('الحجز معلق', 'تم الدفع مرتين')).toBe(false);
  });

  sec('CC-SUP-SEC-006', 'formatted phone numbers (spaces, dashes, Arabic-Indic digits) are blocked', 'ok', () => {
    expect(supportTicketFreeTextBlocked('Call 010 1234 5678', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('Call 010-1234-5678', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('Call +20 101 234 5678', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('اتصل ٠١٠١٢٣٤٥٦٧٨', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('اتصل ۰۱۰ ۱۲۳۴ ۵۶۷۸', null)).toBe(true);
    expect(supportTicketFreeTextBlocked('Call (010) 1234.5678', null)).toBe(true);
    const blob = supportTicketFreeTextWarnings('Call 010 1234 5678', null).join('\n');
    expect(blob).not.toContain('1234');
    for (const benign of ['Booking on 2026-12-13 10:30 failed', 'Refund EGP 1 250.00 pending', 'Order ref_ab12 retried 3 times']) {
      expect([benign, supportTicketFreeTextBlocked(benign, null)]).toEqual([benign, false]);
    }
  });

  sec('CC-SUP-SEC-007', 'service refuses sensitive free text on create and patch; nothing persisted; audit carries warnings, not the value', 'ok', async () => {
    const h = ticketHarness({ tickets: [{ id: 'tk_mx', productScope: 'marketplace', market: 'EG', subject: 'Booking stuck' }] });
    const agent = user('cc_sup_agent', ['support']);

    expect(await apiErr(h.svc.createTicket(agent, { subject: `Call ${SYN_PHONE}` }))).toEqual({ status: 400, code: 'FREE_TEXT_SENSITIVE' });
    expect([...h.tickets.keys()]).toEqual(['tk_mx']);
    expect(await apiErr(h.svc.patchTicket(agent, 'tk_mx', { note: `mail ${SYN_EMAIL}` }))).toEqual({ status: 400, code: 'FREE_TEXT_SENSITIVE' });
    expect(h.tickets.get('tk_mx')!.note).toBeUndefined();

    const blocked = h.audits.filter((a) => a.action === 'internal.support_ticket_free_text_blocked');
    expect(blocked).toHaveLength(2);
    const serialized = JSON.stringify(blocked);
    expect(serialized).not.toContain(SYN_PHONE);
    expect(serialized).not.toContain(SYN_EMAIL);
    expect(blocked.every((a) => Array.isArray(a.metadata.freeTextWarnings) && a.metadata.freeTextWarnings.length > 0)).toBe(true);
  });

  // ── R-10 ticket org / tenant ownership (#187) ──────────────────────────────────────────────────────────────────────────────────

  sec('CC-SUP-SEC-008', 'ownership: non-ACTIVE assignments ignored; empty or wildcard org/tenant ⇒ unrestricted; ids unioned', 'ok', () => {
    expect(ownershipIdsFromAssignments([orgSeat(['org_a']), orgSeat(['org_b'], { tenants: ['tn_b'] })])).toEqual({
      organizationIds: ['org_a', 'org_b'],
      tenantIds: [],
    });
    expect(ownershipIdsFromAssignments([orgSeat(['org_a'], { tenants: ['tn_a'] }), orgSeat([], { status: 'SUSPENDED' })])).toEqual({
      organizationIds: ['org_a'],
      tenantIds: ['tn_a'],
    });
    expect(ownershipIdsFromAssignments([orgSeat(['org_a']), orgSeat(['*'])]).organizationIds).toEqual([]);
  });

  sec('CC-SUP-SEC-009', 'row ABAC: org/tenant-restricted seat denied rows with no or foreign org/tenant; role-less seat denied all', 'ok', () => {
    const scope = ticketScopeFor(user('cc_org_a', ['kiorly_support'], [{ ...orgSeat(['org_a'], { tenants: ['tn_a'] }), role: 'kiorly_support', productScope: 'business' }]));
    const row = { productScope: 'business', market: 'eg', organizationId: 'org_a', tenantId: 'tn_a' };
    expect(assertTicketInScope(scope, row)).toBe(true);
    expect(assertTicketInScope(scope, { ...row, organizationId: null })).toBe(false);
    expect(assertTicketInScope(scope, { ...row, organizationId: 'org_b' })).toBe(false);
    expect(assertTicketInScope(scope, { ...row, tenantId: null })).toBe(false);
    expect(assertTicketInScope(scope, { ...row, tenantId: 'tn_b' })).toBe(false);
    expect(assertTicketInScope(scope, { ...row, market: 'SA' })).toBe(false);
    expect(assertTicketInScope(ticketScopeFor(['patient']), row)).toBe(false);
  });

  sec('CC-SUP-SEC-010', 'list filter is server-side: role-less principal matches nothing; org/tenant filters always applied; query cannot widen', 'ok', () => {
    // CC-SUP-002: fail-closed empty OR (no enforceable tuples) — never a widenable filter.
    const none = ticketScopeWhere(ticketScopeFor(['patient']));
    expect(none).toEqual({ OR: [] });
    const scoped = ticketScopeWhere(ticketScopeFor(user('cc_org_a', ['support'], [orgSeat(['org_a'], { tenants: ['tn_a'] })])));
    expect(scoped).toEqual({
      OR: [{
        productScope: { in: ['marketplace'] },
        market: { in: ['EG'] },
        organizationId: { in: ['org_a'] },
        tenantId: { in: ['tn_a'] },
      }],
    });
    expect(parseTicketProductScope('business', ['marketplace'])).toBeNull();
    expect(parseTicketProductScope('everything', ['marketplace', 'business', 'global'])).toBeNull();
  });

  sec('CC-SUP-SEC-011', 'create refuses spoofed org/tenant ids, out-of-scope known ids, and tenantId outside business; nothing persisted', 'ok', async () => {
    const h = ticketHarness({ orgs: ['org_a', 'org_b'], tenants: ['tn_a', 'tn_b'] });
    const flat = user('cc_flat', ['support']);
    expect(await apiErr(h.svc.createTicket(flat, { subject: 'Spoofed org', organizationId: 'org_ghost' }))).toEqual({ status: 400, code: 'ORG_UNKNOWN' });
    expect(await apiErr(h.svc.createTicket(flat, { subject: 'Tenant on mx', tenantId: 'tn_a' }))).toEqual({ status: 400, code: 'TENANT_SCOPE' });

    const bz = user('cc_bz', ['kiorly_support']);
    expect(await apiErr(h.svc.createTicket(bz, { subject: 'Spoofed tenant', tenantId: 'tn_ghost' }))).toEqual({ status: 400, code: 'TENANT_UNKNOWN' });

    const orgA = user('cc_org_a', ['support'], [orgSeat(['org_a'])]);
    expect(await apiErr(h.svc.createTicket(orgA, { subject: 'Other org', organizationId: 'org_b' }))).toEqual({ status: 403, code: 'FORBIDDEN_ORGANIZATION' });
    const tnA = user('cc_tn_a', ['kiorly_support'], [{ ...orgSeat(['*'], { tenants: ['tn_a'] }), role: 'kiorly_support', productScope: 'business' }]);
    expect(await apiErr(h.svc.createTicket(tnA, { subject: 'Other tenant', tenantId: 'tn_b' }))).toEqual({ status: 403, code: 'FORBIDDEN_TENANT' });

    expect(h.tickets.size).toBe(0);
    const ok = (await h.svc.createTicket(orgA, { subject: 'Own org ticket', organizationId: 'org_a', ref: 'ref_own_org' })) as Rec;
    expect(ok).toMatchObject({ organizationId: 'org_a', productScope: 'marketplace', market: 'EG', createdBy: 'cc_org_a' });
  });

  sec('CC-SUP-SEC-012', 'patch: out-of-scope row answers 404 TICKET_NOT_FOUND and is audited; ownership fields are immutable', 'ok', async () => {
    const h = ticketHarness({
      tickets: [
        { id: 'tk_a', productScope: 'marketplace', market: 'EG', organizationId: 'org_a', subject: 'A' },
        { id: 'tk_b', productScope: 'marketplace', market: 'EG', organizationId: 'org_b', subject: 'B' },
        { id: 'tk_bz', productScope: 'business', market: 'EG', subject: 'BZ' },
      ],
    });
    const orgA = user('cc_org_a', ['support'], [orgSeat(['org_a'])]);
    for (const id of ['tk_b', 'tk_bz', 'tk_missing']) {
      expect([id, await apiErr(h.svc.patchTicket(orgA, id, { status: 'RESOLVED' }))]).toEqual([id, { status: 404, code: 'TICKET_NOT_FOUND' }]);
    }
    expect(h.audits.filter((a) => a.action === 'internal.support_ticket_denied')).toHaveLength(3);
    expect(h.tickets.get('tk_b')!.status).toBe('OPEN');
    for (const field of ['organizationId', 'tenantId', 'productScope', 'market']) {
      expect([field, await apiErr(h.svc.patchTicket(orgA, 'tk_a', { [field]: 'org_b' }))]).toEqual([field, { status: 400, code: 'SCOPE_IMMUTABLE' }]);
    }
    expect(h.tickets.get('tk_a')!.organizationId).toBe('org_a');
  });

  sec('CC-SUP-SEC-013', 'org-restricted seat cannot probe organisation existence (unknown vs out-of-scope answer identically)', 'ok', async () => {
    const h = ticketHarness({ orgs: ['org_a', 'org_b'], tenants: ['tn_a', 'tn_b'] });
    const orgA = user('cc_org_a', ['support'], [orgSeat(['org_a'])]);
    const exists = await apiErr(h.svc.createTicket(orgA, { subject: 'Probe existing', organizationId: 'org_b' }));
    const ghost = await apiErr(h.svc.createTicket(orgA, { subject: 'Probe ghost', organizationId: 'org_ghost' }));
    expect(ghost).toEqual(exists);
    expect(exists).toEqual({ status: 403, code: 'FORBIDDEN_ORGANIZATION' });

    const tnA = user('cc_tn_a', ['kiorly_support'], [{ ...orgSeat(['*'], { tenants: ['tn_a'] }), role: 'kiorly_support', productScope: 'business' }]);
    const tnExists = await apiErr(h.svc.createTicket(tnA, { subject: 'Probe tenant', tenantId: 'tn_b' }));
    const tnGhost = await apiErr(h.svc.createTicket(tnA, { subject: 'Probe tenant', tenantId: 'tn_ghost' }));
    expect(tnGhost).toEqual(tnExists);
    expect(tnExists).toEqual({ status: 403, code: 'FORBIDDEN_TENANT' });
    expect(h.tickets.size).toBe(0);
  });

  sec('CC-SUP-SEC-014', 'expired / not-yet-effective assignments never widen ticket org ownership', 'ok', () => {
    const seats = [
      orgSeat(['org_a']),
      orgSeat([], { effectiveUntil: '2020-01-01T00:00:00Z' }),
      orgSeat(['org_future'], { effectiveFrom: '2999-01-01T00:00:00Z' }),
    ];
    const scope = ticketScopeFor(user('cc_org_a', ['support'], seats));
    // Tuple scope: only the effective org_a seat contributes; ownership helper matches.
    expect(scope.tuples.every((t) => !t.organization || t.organization.includes('org_a'))).toBe(true);
    expect(ownershipIdsFromAssignments(seats)).toEqual({ organizationIds: ['org_a'], tenantIds: [] });
    expect(ownershipIdsFromAssignments([orgSeat(['org_a'], { tenants: ['tn_a'] }), orgSeat([], { effectiveFrom: '2999-01-01T00:00:00Z' })])).toEqual({
      organizationIds: ['org_a'],
      tenantIds: ['tn_a'],
    });

    const lapsed = ticketScopeFor(user('cc_lapsed', ['support'], [orgSeat([], { effectiveUntil: '2020-01-01T00:00:00Z' }), orgSeat([], { status: 'SUSPENDED' })]));
    expect(lapsed.productScopes).toEqual([]);
    expect(lapsed.tuples).toEqual([]);
    expect(ticketScopeWhere(lapsed)).toEqual({ OR: [] });
  });

  // ── JIT scrub / PAM (#184) ─────────────────────────────────────────────────────────────────────────────────────────────────────

  sec('CC-SUP-SEC-015', 'JIT request plan: legacy broad → ROLE_INVALID, mixed brands, off-product role and out-of-market all refused', 'ok', () => {
    const reason = 'Synthetic incident needs elevation';
    for (const legacy of ['ops_admin', 'finance', 'support', 'growth_admin', 'platform_owner', 'super_admin', 'doctor', 'patient']) {
      const r = planJitRequest({ roles: [legacy], reason });
      expect([legacy, r.ok, !r.ok && r.error.code]).toEqual([legacy, false, 'ROLE_INVALID']);
    }
    const legacyMix = planJitRequest({ roles: ['marketplace_super_admin', 'ops_admin'], reason });
    expect(!legacyMix.ok && legacyMix.error.details?.allowed).toEqual([...JIT_ALLOW_ROLES]);
    expect([...JIT_ALLOW_ROLES].sort()).toEqual(['business_super_admin', 'marketplace_super_admin']);

    const mixed = planJitRequest({ roles: ['marketplace_super_admin', 'business_super_admin'], reason });
    expect(!mixed.ok && mixed.error.code).toBe('MIXED_ROLES');
    const offProduct = planJitRequest({ roles: ['marketplace_super_admin'], scope: { product: 'business' }, reason });
    expect(!offProduct.ok && offProduct.error.code).toBe('SCOPE_ROLE_MISMATCH');
    const sa = planJitRequest({ roles: ['marketplace_super_admin'], scope: { market: 'SA' }, reason }, { CONTROL_CENTER_MARKETS: 'EG,SA' });
    expect(!sa.ok && sa.error.code).toBe('FORBIDDEN_COUNTRY');
  });

  sec('CC-SUP-SEC-016', 'JIT maker-checker: SELF_JIT, non-owner request/approve FORBIDDEN, SELF_APPROVAL, SECOND_PERSON_REQUIRED', 'ok', () => {
    const owner = { sub: 'owner_1', roles: ['platform_owner'] };
    const mxSuper = { sub: 'mx_1', roles: ['marketplace_super_admin'] };
    expect(requestDecision(owner, 'owner_1')).toMatchObject({ ok: false, code: 'SELF_JIT' });
    expect(requestDecision(mxSuper, 'agent_2')).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(requestDecision(owner, '')).toMatchObject({ ok: false, code: 'GRANTEE_REQUIRED' });
    expect(requestDecision(owner, 'agent_2')).toEqual({ ok: true });

    const row = { granteeSub: 'agent_2', requestedBy: 'owner_1', grantedBy: 'owner_1', requestedRoles: ['marketplace_super_admin'] };
    expect(approvalDecision({ sub: 'agent_2', roles: ['platform_owner'] }, row)).toMatchObject({ ok: false, code: 'SELF_APPROVAL' });
    expect(approvalDecision(owner, row)).toMatchObject({ ok: false, code: 'SECOND_PERSON_REQUIRED' });
    expect(approvalDecision({ sub: 'mx_2', roles: ['marketplace_super_admin', 'ops_admin'] }, row)).toMatchObject({ ok: false, code: 'FORBIDDEN' });
    expect(approvalDecision({ sub: 'owner_2', roles: ['platform_owner'] }, row)).toEqual({ ok: true });
  });

  sec('CC-SUP-SEC-017', 'JIT grants apply fail-closed; non-internal tokens never load grants; a load error yields no roles and is not cached', 'ok', async () => {
    const g = { scopeProduct: 'marketplace', scopeMarket: 'EG', scopeVertical: null, scopeOrgId: 'org_a' };
    expect(grantAppliesTo(g, { market: 'EG', workspace: 'marketplace', orgId: 'org_a' })).toBe(true);
    expect(grantAppliesTo(g, { market: 'EG', workspace: 'marketplace' })).toBe(false);
    expect(grantAppliesTo(g, { market: 'SA', workspace: 'marketplace', orgId: 'org_a' })).toBe(false);
    expect(grantAppliesTo(g, { market: 'EG', workspace: 'business', orgId: 'org_a' })).toBe(false);
    expect(grantAppliesTo({ ...g, scopeOrgId: null, scopeVertical: 'pharmacy' }, { market: 'EG', workspace: 'marketplace' })).toBe(false);

    const cache = new JitGrantCache<JitActiveGrant>(15_000);
    let loads = 0;
    const grant: JitActiveGrant = { id: 'g1', grantedRoles: ['marketplace_super_admin'], expiresAt: new Date(Date.now() + 60_000), scopeProduct: null, scopeMarket: null, scopeVertical: null, scopeOrgId: null };
    const load = async () => (loads++, [grant]);
    expect(await resolveActiveJitRoles('patient_1', ['patient'], isInternalRole, load, {}, cache)).toEqual([]);
    expect(await resolveActiveJitRoles(undefined, ['support'], isInternalRole, load, {}, cache)).toEqual([]);
    expect(loads).toBe(0);
    const failing = async (): Promise<JitActiveGrant[]> => {
      throw new Error('db down');
    };
    expect(await resolveActiveJitRoles('agent_2', ['support'], isInternalRole, failing, {}, cache)).toEqual([]);
    expect(cache.get('agent_2')).toBeUndefined();
  });

  sec('CC-SUP-SEC-018', 'JIT lifecycle: revoked/expired win over stored status; TTL capped at 8h; expiry outbox carries refs + roles only, mock delivery', 'ok', () => {
    const now = new Date('2026-12-13T12:00:00Z');
    expect(effectiveJitStatus({ status: 'ACTIVE', expiresAt: new Date(now.getTime() + 1), revokedAt: now }, now)).toBe('REVOKED');
    expect(effectiveJitStatus({ status: 'APPROVED', expiresAt: now, revokedAt: null }, now)).toBe('EXPIRED');
    expect(effectiveJitStatus({ status: 'bogus', expiresAt: new Date(now.getTime() - 1), revokedAt: null }, now)).toBe('EXPIRED');

    const plan = planJitRequest({ roles: ['business_super_admin'], ttlMinutes: 10_000, reason: 'Synthetic overnight incident' });
    expect(plan.ok && plan.plan.ttlMinutes).toBe(JIT_TTL_MAX_MIN);
    expect(JIT_TTL_MAX_MIN).toBe(480);

    const evt = jitNotifyOutboxEvent(
      { id: 'g1', granteeSub: 'agent_2', grantedRoles: [], requestedRoles: ['business_super_admin'], expiresAt: now, scopeProduct: 'business', scopeMarket: 'EG' },
      'EXPIRED',
      now,
    );
    expect(Object.keys(evt.payload).sort()).toEqual(['delivery', 'expiresAt', 'grantId', 'granteeSub', 'kind', 'notifiedAt', 'roles', 'scopeMarket', 'scopeProduct']);
    expect(evt.payload.delivery).toBe('mock');
    expect(evt.target).toBe('INTERNAL');
  });

  // ── R-17 / CC-SUP-001 migration apply (trusted MAPR approvalId + digest) ───────────────────────────────────────────────────────

  const approvalId = 'MAPR-01JF0000000000000000000000';
  const mappings = (): MigrationApplyMapping[] => [
    { passportSub: 'sub_b', fromRoles: ['super_admin'], toRoles: ['platform_owner'] },
    { passportSub: 'sub_a', fromRoles: ['super_admin', 'ops_admin'], toRoles: ['platform_owner', 'ops_admin'] },
  ];
  /** SEC-04: historical Super Admin → Platform Owner only when founder-named. */
  const namedPlatformOwnerSubs = ['sub_a', 'sub_b'];
  const approvedBody = (m: MigrationApplyMapping[] = mappings()) => ({
    approvalId,
    mappingsDigest: computeMigrationMappingsDigest(m),
    mappings: m,
    namedPlatformOwnerSubs,
  });

  sec('CC-SUP-SEC-019', 'migration digest is canonical (order-insensitive) and tamper-evident against a trusted approvalId', 'ok', () => {
    const digest = computeMigrationMappingsDigest(mappings());
    expect(computeMigrationMappingsDigest([...mappings()].reverse())).toBe(digest);
    expect(MIGRATION_APPROVAL_ID_PATTERN.test(approvalId)).toBe(true);
    expect(validateMigrationApplyRequest(approvedBody()).ok).toBe(true);

    // Tamper passportSub while still founder-naming the attacker so SEC-04 naming does not
    // short-circuit before the digest integrity check (CC-SUP-SEC-019 intent).
    const swapped = mappings().map((m) => (m.passportSub === 'sub_a' ? { ...m, passportSub: 'sub_attacker' } : m));
    expect(validateMigrationApplyRequest({
      approvalId,
      mappingsDigest: digest,
      mappings: swapped,
      namedPlatformOwnerSubs: ['sub_attacker', 'sub_b'],
    })).toMatchObject({
      ok: false,
      code: 'APPROVAL_DIGEST_MISMATCH',
    });
    // Unnamed conversion of the same tampered body is refused as privilege expansion (SEC-04).
    expect(validateMigrationApplyRequest({
      approvalId,
      mappingsDigest: digest,
      mappings: swapped,
      namedPlatformOwnerSubs: ['sub_b'],
    })).toMatchObject({ ok: false, code: 'PRIVILEGE_EXPANSION' });
    // Digest-only / chat FOUNDER refs are not approvals (CC-SUP-001) — refuse before digest compare.
    expect(
      validateMigrationApplyRequest({
        founderApprovalRef: 'FOUNDER-approved-by-chat',
        mappingsDigest: digest,
        mappings: mappings(),
        namedPlatformOwnerSubs,
      }),
    ).toMatchObject({ ok: false, code: 'TRUSTED_APPROVAL_REQUIRED' });
  });

  sec('CC-SUP-SEC-020', 'migration apply refuses product-super minting, oversize batches, off-proposal roles and missing approvalId', 'ok', () => {
    const withApproval = (m: MigrationApplyMapping[]) => ({
      approvalId,
      mappingsDigest: computeMigrationMappingsDigest(m),
      mappings: m,
      namedPlatformOwnerSubs,
    });
    const mint = [{ passportSub: 'sub_a', fromRoles: ['ops_admin'], toRoles: ['marketplace_super_admin'] }];
    expect(validateMigrationApplyRequest(withApproval(mint))).toMatchObject({ ok: false, code: 'PRIVILEGE_EXPANSION' });
    const widen = [{ passportSub: 'sub_a', fromRoles: ['ops_admin'], toRoles: ['ops_admin', 'growth_admin'] }];
    expect(validateMigrationApplyRequest(withApproval(widen))).toMatchObject({ ok: false, code: 'MAPPING_MISMATCH' });
    const big = Array.from({ length: MAX_MIGRATION_APPLY_MAPPINGS + 1 }, (_, i) => ({
      passportSub: `sub_${i}`,
      fromRoles: ['super_admin'],
      toRoles: ['platform_owner'],
    }));
    expect(validateMigrationApplyRequest({ approvalId, mappingsDigest: computeMigrationMappingsDigest(mappings()), mappings: big, namedPlatformOwnerSubs })).toMatchObject({
      ok: false,
      code: 'MAPPINGS_TOO_LARGE',
    });
    expect(validateMigrationApplyRequest({ founderApprovalRef: 'short', mappings: mappings() })).toMatchObject({
      ok: false,
      code: 'TRUSTED_APPROVAL_REQUIRED',
    });
  });

  sec('CC-SUP-SEC-021', 'migration apply requires a Passport MigrationApproval id (MAPR-…), not a body-derivable FOUNDER digest ref', 'ok', () => {
    const digest = computeMigrationMappingsDigest(mappings());
    expect(validateMigrationApplyRequest({ founderApprovalRef: `FOUNDER-${digest.slice(0, 16)}`, mappingsDigest: digest, mappings: mappings(), namedPlatformOwnerSubs })).toMatchObject({
      ok: false,
      code: 'TRUSTED_APPROVAL_REQUIRED',
    });
    expect(validateMigrationApplyRequest({ approvalId: `FOUNDER-${digest}`, mappingsDigest: digest, mappings: mappings(), namedPlatformOwnerSubs })).toMatchObject({
      ok: false,
      code: 'APPROVAL_UNKNOWN',
    });
    expect(validateMigrationApplyRequest(approvedBody())).toMatchObject({
      ok: true,
      approvalId,
      mappingsDigest: digest,
    });
  });

  // ── Export TTL, audit redaction, clinical deny, lookup / search (merged Wave 1–2) ──────────────────────────────────────────────

  sec('CC-SUP-SEC-022', 'export download token: forged prefix, tampered claims, oversize and expired tokens refused; artifacts expire; audit has no payload', 'ok', async () => {
    const now = Date.now();
    const { token } = issueExportDownloadToken({ exportId: 'cxe_syn', scope: 'leads', actor: 'cc_a', expiresAt: new Date(now + 60_000) }, now);
    const ok = verifyExportDownloadToken(token, now);
    expect(ok.ok && ok.claims.actor).toBe('cc_a');

    const [prefix, body, sig] = token.split('.');
    const claims = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'));
    const forgedBody = Buffer.from(JSON.stringify({ ...claims, actor: 'cc_attacker' })).toString('base64url');
    expect(verifyExportDownloadToken(`${prefix}.${forgedBody}.${sig}`, now)).toEqual({ ok: false, reason: 'BAD_SIGNATURE' });
    expect(verifyExportDownloadToken(`kxce0.${body}.${sig}`, now)).toEqual({ ok: false, reason: 'MALFORMED' });
    expect(verifyExportDownloadToken(`${token}${'A'.repeat(2048)}`, now)).toEqual({ ok: false, reason: 'MALFORMED' });
    expect(verifyExportDownloadToken(token, now + 61_000)).toEqual({ ok: false, reason: 'EXPIRED' });

    const created = new Date(now);
    const art = await putExportArtifact({ scope: 'leads', actor: 'cc_a', filename: 'l.csv', contentType: 'text/csv', body: `ref\n${SYN_PHONE}`, rows: 1, truncated: false, markets: ['EG'], createdAt: created });
    expect(await getExportArtifact(art.id, new Date(now + CONTROL_CENTER_EXPORT_TTL_MS - 1))).not.toBeNull();
    expect(await getExportArtifact(art.id, new Date(now + CONTROL_CENTER_EXPORT_TTL_MS))).toBeNull();

    const meta = buildExportAuditMetadata({ exportId: art.id, scope: 'leads', rows: 1, byteLength: art.byteLength, expiresAt: art.expiresAt, outcome: 'GENERATED', markets: ['EG'] });
    expect(JSON.stringify(meta)).not.toContain(SYN_PHONE);
    expect(Object.keys(meta)).not.toEqual(expect.arrayContaining(['body']));
  });

  sec('CC-SUP-SEC-023', 'audit center: metadata is allow-list redacted; cross-workspace and out-of-market rows are hidden', 'ok', () => {
    const meta = { code: 'FORBIDDEN_WORKSPACE', market: 'EG', note: 'free text', phone: SYN_PHONE, diagnosis: 'x', subject: 'y', email: SYN_EMAIL };
    expect(redactAuditMetadata(meta)).toEqual({ code: 'FORBIDDEN_WORKSPACE', market: 'EG' });
    expect(JSON.stringify(projectAuditEvent({ id: 'a1', actor: 'cc_a', action: 'internal.x', resource: 'control-center', metadata: meta, createdAt: new Date(0) }))).not.toContain(SYN_PHONE);

    const bzRow = { action: 'internal.ticket', resource: 'control-center', metadata: { workspace: 'business' } };
    expect(eventVisibleToCaller(bzRow, ['marketplace'], ['EG'])).toBe(false);
    expect(eventVisibleToCaller(bzRow, ['business'], ['EG'])).toBe(true);
    expect(eventVisibleToCaller(bzRow, ['global'], ['EG'])).toBe(true);
    expect(eventVisibleToCaller({ ...bzRow, metadata: { workspace: 'business', market: 'SA' } }, ['global'], ['EG'])).toBe(false);
    expect(eventVisibleToCaller({ action: 'booking.created', resource: 'Booking', metadata: {} }, ['global'], ['EG'])).toBe(false);
  });

  sec('CC-SUP-SEC-024', 'clinical deny: even platform_owner (with or without a purpose) is refused; unknown fields fail closed; nested PHI stripped', 'ok', () => {
    expect(CONTROL_CENTER_CLINICAL_PURPOSES).toHaveLength(0);
    for (const input of [
      { roles: ['platform_owner'], kind: 'encounter' },
      { roles: ['platform_owner'], kind: 'prescription', purpose: 'treatment' },
      { roles: [], kind: 'lab_result' },
      { roles: ['kiorly_support'], kind: 'radiology_report' },
    ]) {
      let status = 0;
      let code = '';
      try {
        denyUnrestrictedClinicalAdminRead(input);
      } catch (e) {
        status = (e as ApiError).getStatus();
        code = (e as ApiError).code;
      }
      expect([input.kind, status, code]).toEqual([input.kind, 403, 'FORBIDDEN_CLINICAL_DATA']);
    }

    expect(classifyAdminPatientField('someNewField')).toBe('CLINICAL_DENIED');
    const stripped = stripClinicalFieldsFromAdminResponse({
      accountId: 'kx_syn',
      diagnosis: 'x',
      someNewField: 'y',
      contact: { phoneMasked: '0101****678', phone: SYN_PHONE },
      bookings: [{ ref: 'bk_1', notes: 'clinical' }],
    });
    expect(stripped).toEqual({ accountId: 'kx_syn', contact: { phoneMasked: '0101****678' }, bookings: [{ ref: 'bk_1' }] });
    expect(() => assertAdminPatientResponseHasNoClinical({ accountId: 'kx_syn', contact: { phone: SYN_PHONE } })).toThrow();
  });

  sec('CC-SUP-SEC-025', 'lookup / search refuse raw identifiers and category widening; elevation kill switch refuses when explicitly off', 'ok', () => {
    for (const raw of [SYN_PHONE, SYN_INTL, SYN_EMAIL, 'Synthetic Person Name']) {
      expect(() => assertPatientLookupRef(raw)).toThrow('REF_FORBIDDEN');
    }
    expect(assertPatientLookupRef('kx_syn123')).toBe('kx_syn123');

    expect(normalizeAdminSearchQuery(SYN_PHONE)).toEqual({ ok: false, reason: 'IDENTIFIER_NOT_ALLOWED' });
    expect(adminSearchCategoriesForRoles(['patient'])).toEqual(['reference']);
    expect(adminSearchCategoriesForRoles(['support'])).not.toContain('staff');
    expect(() => assertAdminSearchCategory(['support'], 'staff')).toThrow('FORBIDDEN_SEARCH_CATEGORY');
    expect(() => assertAdminSearchCategory(['patient'], 'tickets')).toThrow('FORBIDDEN_SEARCH_CATEGORY');
    expect(adminSearchCategoriesForRoles(['platform_owner'])).toEqual([...ADMIN_SEARCH_CATEGORIES]);

    expect(controlCenterCapabilityDenial('elevation', { CONTROL_CENTER_ELEVATION_ENABLED: 'false' })).toMatchObject({ code: 'FEATURE_DISABLED', capability: 'elevation' });
    expect(controlCenterCapabilityDenial('adminWrites', { CONTROL_CENTER_ADMIN_WRITES_ENABLED: 'off' })).toMatchObject({ code: 'FEATURE_DISABLED' });
    expect(controlCenterCapabilityDenial('elevation', {})).toBeNull();
  });

  it('registers CC-SUP-SEC-001..025 exactly once, and records which cases are red (it.failing) or not on tip (todo)', () => {
    const ids = REGISTRY.map((r) => r.id);
    expect(ids).toEqual(Array.from({ length: 25 }, (_, i) => `CC-SUP-SEC-${String(i + 1).padStart(3, '0')}`));
    expect(REGISTRY.filter((r) => r.mode === 'failing').map((r) => r.id)).toEqual([]);
    // CC-SUP-SEC-021 closed by CC-SUP-001 (trusted MAPR approvalId); no remaining todos in this suite.
    expect(REGISTRY.filter((r) => r.mode === 'todo').map((r) => r.id)).toEqual([]);
  });
});
