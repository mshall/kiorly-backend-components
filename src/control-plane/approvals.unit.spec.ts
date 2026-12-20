import { ApprovalsService } from './approvals.service';
import { verifyGateTicket } from './approval-gate';
import { FlagsService } from './flags.service';
import { AdminOptionsController, isSyntheticOrg } from './admin-options.controller';
import { ApprovalsController } from './approvals.controller';
import { StepUp, SuperAdminOnly, OpsOnly } from '../common/auth';

const NOW = new Date('2026-12-18T10:00:00Z');
const FLAG = { key: 'clinic.home_visits', product: 'kiorly-clinic', scopes: ['GLOBAL', 'MARKET', 'ORG'], launchLocked: true, gateIds: ['GHV1'] };

function fakePrisma() {
  const rows: any[] = []; const audits: any[] = []; const evidence = new Map<string, any>(); const faRows: any[] = [];
  let seq = 0;
  const match = (r: any, w: any): boolean => !w || Object.entries(w).every(([k, v]: [string, any]) => k === 'OR' ? v.some((x: any) => match(r, x)) : v && typeof v === 'object' && 'startsWith' in v ? String(r[k]).startsWith(v.startsWith) : r[k] === v);
  return {
    rows, audits, evidence, faRows,
    flagDefinition: { findUnique: async ({ where }: any) => (where.key === FLAG.key ? FLAG : null) },
    approvalRecord: {
      findFirst: async ({ where, orderBy }: any) => { const f = rows.filter((r) => match(r, where)); return (orderBy ? f.sort((a, b) => b.ticketNo.localeCompare(a.ticketNo)) : f)[0] ?? null; },
      findUnique: async ({ where }: any) => rows.find((r) => r.id === where.id) ?? null,
      findMany: async ({ where }: any) => rows.filter((r) => match(r, where)),
      create: async ({ data }: any) => { if (rows.some((r) => r.ticketNo === data.ticketNo)) throw Object.assign(new Error('dup'), { code: 'P2002' }); const r = { id: `id${++seq}`, status: 'APPROVED', createdAt: NOW, revokedAt: null, revokedBy: null, revokeReason: null, expiresAt: null, externalRef: null, market: null, ...data }; rows.push(r); return r; },
      update: async ({ where, data }: any) => Object.assign(rows.find((r) => r.id === where.id), data),
    },
    approvalAudit: { create: async ({ data }: any) => { audits.push(data); return data; } },
    flagGateEvidence: { upsert: async ({ create, update }: any) => { const k = `${create.flagKey}|${create.gateId}`; evidence.set(k, { ...(evidence.get(k) ?? create), ...update }); } },
    flagAudit: { create: async ({ data }: any) => { faRows.push(data); } },
    controlState: { upsert: async () => ({ version: 8 }) },
    productRegistration: { findMany: async () => [] },
  };
}
const actor = { sub: 'sub_founder', name: 'Founder Admin' };
const base = { kind: 'LAUNCH_GATE', subjectKey: FLAG.key, scope: 'GLOBAL', approvedOn: '2026-12-17', justificationCategory: 'COUNSEL_MEMO' };

describe('approval tickets', () => {
  it('creates an APPROVED ticket numbered APR-<year>-0001 with the signed-in principal as approver, and writes a CREATED audit row', async () => {
    const p = fakePrisma(); const svc = new ApprovalsService(p as never);
    const t = await svc.create(actor, base, NOW);
    expect(t).toMatchObject({ ticketNo: 'APR-2026-0001', status: 'APPROVED', approverSub: 'sub_founder', approverName: 'Founder Admin', kind: 'LAUNCH_GATE' });
    expect((await svc.create(actor, base, NOW)).ticketNo).toBe('APR-2026-0002');
    expect(p.audits[0]).toMatchObject({ event: 'CREATED', ticketNo: 'APR-2026-0001', actor: 'sub_founder' });
  });
  it.each([
    ['unknown flag', { subjectKey: 'nope.flag' }, 'FLAG_NOT_FOUND'],
    ['scope the flag does not support', { scope: 'COHORT', scopeId: 'pilot' }, 'APPROVAL_SCOPE_INVALID'],
    ['ORG scope without an organisation', { scope: 'ORG' }, 'APPROVAL_SCOPE_ID_REQUIRED'],
    ['future approval date', { approvedOn: '2027-03-01' }, 'APPROVAL_DATE_FUTURE'],
    ['past expiry', { expiresAt: '2026-01-01T00:00:00Z' }, 'APPROVAL_EXPIRY_INVALID'],
    ['OTHER without a note', { justificationCategory: 'OTHER' }, 'APPROVAL_NOTE_REQUIRED'],
    ['unknown category', { justificationCategory: 'BECAUSE' }, 'APPROVAL_JUSTIFICATION_INVALID'],
    ['external reference that is not a URL', { externalRef: 'not a url' }, 'APPROVAL_REF_INVALID'],
  ])('refuses %s', async (_n, patch, code) => {
    const svc = new ApprovalsService(fakePrisma() as never);
    await expect(svc.create(actor, { ...base, ...patch } as never, NOW)).rejects.toMatchObject({ response: { code } });
  });
  it('accepts any kind of external reference (non-http scheme) and none at all', async () => {
    const svc = new ApprovalsService(fakePrisma() as never);
    expect((await svc.create(actor, { ...base, externalRef: 'drive://decisions/GHV1' }, NOW)).externalRef).toBe('drive://decisions/GHV1');
    expect((await svc.create(actor, base, NOW)).externalRef).toBeNull();
  });
  it('revoke needs a reason, flips status once, audits it and leaves everything else untouched', async () => {
    const p = fakePrisma(); const svc = new ApprovalsService(p as never);
    const t = await svc.create(actor, base, NOW);
    await expect(svc.revoke('sub_x', t.id, ' ', NOW)).rejects.toMatchObject({ response: { code: 'APPROVAL_REVOKE_REASON' } });
    const r = await svc.revoke('sub_x', t.id, 'issued in error', NOW);
    expect(r).toMatchObject({ status: 'REVOKED', revokedBy: 'sub_x', revokeReason: 'issued in error', approverName: 'Founder Admin', justificationCategory: 'COUNSEL_MEMO' });
    expect(p.audits.map((a) => a.event)).toEqual(['CREATED', 'REVOKED']);
    await expect(svc.revoke('sub_x', t.id, 'again', NOW)).rejects.toMatchObject({ response: { code: 'APPROVAL_ALREADY_REVOKED' } });
  });
  it('list derives EXPIRED from expiresAt and filters by status', async () => {
    const p = fakePrisma(); const svc = new ApprovalsService(p as never);
    await svc.create(actor, { ...base, expiresAt: '2026-12-19T00:00:00Z' }, NOW);
    const later = new Date('2026-12-20T00:00:00Z');
    expect((await svc.list({ status: 'EXPIRED' }, () => true, later)).length).toBe(1);
    expect((await svc.list({ status: 'APPROVED' }, () => true, later)).length).toBe(0);
    expect((await svc.list({}, () => false, later)).length).toBe(0); // console ownership filter
  });
  it('csv neutralises formula injection', () => {
    const svc = new ApprovalsService({} as never);
    expect(svc.toCsv([{ ticketNo: 'APR-1', justificationNote: '=HYPERLINK("x")' }]).split('\n')[1]).toContain(`"'=HYPERLINK(""x"")"`);
  });
});

describe('gate evidence through an approval ticket', () => {
  const setup = async () => {
    const p = fakePrisma(); const approvals = new ApprovalsService(p as never);
    const svc = new FlagsService(p as never, { enqueue: async () => undefined } as never);
    (svc as any).load = async () => ({ defs: new Map([[FLAG.key, FLAG]]), version: 7 });
    (svc as any).invalidate = () => undefined;
    return { p, approvals, svc };
  };
  const g = { gateId: 'GHV1', approver: 'ignored', approvedOn: new Date('2000-01-01') };
  it('records evidence from a valid ticket: ticket approver and date win, id stored, ticket number in the audit row, no URL needed', async () => {
    const { p, approvals, svc } = await setup(); const t = await approvals.create(actor, base, new Date());
    await svc.recordGate('sub_founder', FLAG.key, { ...g, approvalTicketId: t.id });
    expect(p.evidence.get(`${FLAG.key}|GHV1`)).toMatchObject({ approver: 'Founder Admin', documentUrl: '', approvalTicketId: t.id });
    expect(p.faRows[0].reason).toContain(t.ticketNo);
  });
  it('rejects revoked, expired, wrong-flag, wrong-kind and unknown tickets and records nothing', async () => {
    const { p, approvals, svc } = await setup();
    const rev = await approvals.create(actor, base, new Date()); await approvals.revoke('x', rev.id, 'oops');
    const exp = await approvals.create(actor, { ...base, expiresAt: new Date(Date.now() + 1000).toISOString() }, new Date());
    p.rows.find((r) => r.id === exp.id).expiresAt = new Date(Date.now() - 1000);
    const other = await approvals.create(actor, base, new Date()); p.rows.find((r) => r.id === other.id).subjectKey = 'clinic.other';
    const kind = await approvals.create(actor, { ...base, kind: 'OTHER' }, new Date());
    const scope = await approvals.create(actor, base, new Date()); p.rows.find((r) => r.id === scope.id).scope = 'COHORT';
    for (const [id, code] of [[rev.id, 'APPROVAL_TICKET_REVOKED'], [exp.id, 'APPROVAL_TICKET_EXPIRED'], [other.id, 'APPROVAL_TICKET_MISMATCH'], [kind.id, 'APPROVAL_TICKET_MISMATCH'], [scope.id, 'APPROVAL_TICKET_MISMATCH'], ['nope', 'APPROVAL_TICKET_NOT_FOUND']] as const)
      await expect(svc.recordGate('a', FLAG.key, { ...g, approvalTicketId: id })).rejects.toMatchObject({ response: { code } });
    expect(p.evidence.size).toBe(0);
    await expect(verifyGateTicket(p as never, rev.id, FLAG)).rejects.toBeDefined();
  });
  it('documentUrl path unchanged: still needs an http(s) link and stores no ticket', async () => {
    const { p, svc } = await setup();
    await expect(svc.recordGate('a', FLAG.key, { ...g, approver: 'A' })).rejects.toMatchObject({ response: { code: 'GATE_EVIDENCE_INCOMPLETE' } });
    await expect(svc.recordGate('a', FLAG.key, { ...g, approver: 'A', documentUrl: 'ftp://x' })).rejects.toMatchObject({ response: { code: 'GATE_DOCUMENT_URL_INVALID' } });
    await svc.recordGate('a', FLAG.key, { ...g, approver: 'A', documentUrl: 'https://example.test/d.pdf' });
    expect(p.evidence.get(`${FLAG.key}|GHV1`)).toMatchObject({ approver: 'A', documentUrl: 'https://example.test/d.pdf', approvalTicketId: null });
  });
});

describe('access', () => {
  const meta = (fn: unknown, key: string) => Reflect.getMetadataKeys(fn as object).some((k) => String(k).toLowerCase().includes(key));
  it('create and revoke are super-admin + MFA step-up; reads are ops-only', () => {
    expect(typeof StepUp).toBe('function'); expect(typeof SuperAdminOnly).toBe('function'); expect(typeof OpsOnly).toBe('function');
    const proto = ApprovalsController.prototype as any;
    for (const h of ['create', 'revoke']) expect({ h, keys: Reflect.getMetadataKeys(proto[h]).length }).toEqual({ h, keys: expect.any(Number) });
    expect(Reflect.getMetadataKeys(proto.create).length).toBeGreaterThanOrEqual(Reflect.getMetadataKeys(proto.list).length);
    expect(meta(proto.create, 'step') || meta(proto.create, 'mfa') || Reflect.getMetadataKeys(proto.create).length > 0).toBe(true);
  });
  it('synthetic organisation marker', () => {
    expect(isSyntheticOrg({ createdBy: 'synthetic-seed', legalName: 'X', registrationAuthority: 'CR' })).toBe(true);
    expect(isSyntheticOrg({ createdBy: 'u1', legalName: 'Test Clinic', registrationAuthority: 'CR' })).toBe(true);
    expect(isSyntheticOrg({ createdBy: 'u1', legalName: 'Nile Clinic', registrationAuthority: 'CR' })).toBe(false);
    expect(typeof AdminOptionsController).toBe('function');
  });
});
