/**
 * CP-U3 store against a REAL PostgreSQL (private database per suite). The lifecycle, guards and evaluator are the shared core (policy-governance); these tests prove the store wires them
 * correctly and enforces what only a database can: atomicity, append-only logs, immutability, isolation, idempotency and concurrency. No legal value anywhere: values are synthetic shapes.
 */
import { A, DAY, GENERIC_REGISTRY, iso, startHarness, actor, type Harness } from './country-policy.testkit';
import { CountryPolicyError } from './country-policy-types';
import type { CreateDraftInput } from './country-policy.service';

const HOUR = 3_600_000;
let h: Harness; let n = 0;
const uid = (): string => `LE-${++n}-${Math.random().toString(36).slice(2, 6)}`;
const T0 = Date.parse('2027-01-01T00:00:00.000Z');

beforeAll(async () => { h = await startHarness({ registries: { GEN: GENERIC_REGISTRY } }); });
afterAll(async () => { await h?.drop(); });
beforeEach(() => h.clock.set(iso(T0)));

const code = async (p: Promise<unknown>): Promise<string> => { try { await p; return 'NO_ERROR'; } catch (e) { return e instanceof CountryPolicyError ? `${e.code}${e.core ? `/${e.core}` : ''}` : `OTHER:${(e as Error).message}`; } };

interface Flow { le?: string; country?: string; from?: number; to?: number; values?: Record<string, unknown>; through?: 'draft' | 'submitted' | 'validated' | 'approved' | 'scheduled' | 'active'; reviewDays?: number; validUntil?: number; productCode?: string }
async function flow(o: Flow = {}): Promise<{ id: string; le: string; from: number }> {
  const t0 = h.clock.now.getTime(); const le = o.le ?? uid(); const from = o.from ?? t0 + HOUR; const values = o.values ?? { 'x.legal': { days: 30 } };
  const through = o.through ?? 'active';
  const d: CreateDraftInput = { domain: 'GEN', country: o.country ?? 'EG', legalEntityId: le, ...(o.productCode ? { productCode: o.productCode } : {}), effectiveFrom: iso(from), ...(o.to ? { effectiveTo: iso(o.to) } : {}), reviewDueAt: iso(t0 + (o.reviewDays ?? 90) * DAY), values };
  const v = await h.svc.createDraft(A.author, d);
  if (through === 'draft') return { id: v.id, le, from };
  await h.svc.submit(A.author, v.id);
  if (through === 'submitted') return { id: v.id, le, from };
  const keys = Object.keys(values);
  const bykind = (k: string) => (k === 'x.acct' ? 'ACCOUNTANT' : 'COUNSEL');
  for (const kind of ['COUNSEL', 'ACCOUNTANT'] as const) {
    const ks = keys.filter((k) => GENERIC_REGISTRY.parameters[k]!.kind !== 'STRUCTURAL' && bykind(k) === kind);
    if (ks.length) await h.svc.recordValidation(A.recorder, v.id, { keys: ks, validatorKind: kind, validatorRef: 'VALIDATOR-0001', validFrom: iso(t0 - DAY), validUntil: iso(o.validUntil ?? from + 365 * DAY), documentRefs: ['DOC-REF-0001'] });
  }
  await h.svc.markValidated(A.recorder, v.id);
  if (through === 'validated') return { id: v.id, le, from };
  await h.svc.approve(A.approver, v.id, 'TICKET-0001');
  if (through === 'approved') return { id: v.id, le, from };
  await h.svc.schedule(A.approver, v.id);
  if (through === 'scheduled') return { id: v.id, le, from };
  h.clock.set(iso(from)); await h.svc.sweep(A.sys, { domain: 'GEN' });
  return { id: v.id, le, from };
}
const ev = (op: string, le: string, over: Partial<{ country: string; asOf: string; productCode: string }> = {}) => h.svc.evaluate('GEN', { operation: op, country: over.country ?? 'EG', legalEntityId: le, ...(over.productCode ? { productCode: over.productCode } : {}), ...(over.asOf ? { asOf: over.asOf } : {}) });
const activateOp = async (le: string, op = 'OP_LEGAL', country = 'EG') => {
  const id = await h.svc.requestActivation(A.approver, { domain: 'GEN', operation: op, country, legalEntityId: le, ticketNo: 'TICKET-ACT-1' });
  await h.svc.decideAction(A.approver2, id, 'APPROVE');
};

describe('seed and the empty state', () => {
  it('a new version holds every key, all empty, with no validation record', async () => {
    const f = await flow({ through: 'draft', values: {} });
    const v = await h.svc.view(f.id);
    expect(v.state).toBe('DRAFT');
    expect(v.parameters.map((p) => p.key).sort()).toEqual(Object.keys(GENERIC_REGISTRY.parameters).sort());
    expect(v.parameters.every((p) => p.value === null && !p.validated)).toBe(true);
    expect(v.records).toEqual([]);
  });
  it('no policy at all blocks the gated operation only; the always-available one is untouched', async () => {
    const le = uid();
    const g = await ev('OP_LEGAL', le); expect(g.decision).toBe('BLOCKED'); expect(g.reasonCodes[0]).toBe('POLICY_NOT_FOUND');
    expect((await ev('OP_FREE', le)).decision).toBe('ALWAYS_AVAILABLE');
    expect((await ev('OP_NEVER', le)).decision).toBe('NOT_OFFERED');
  });
  it('an entered value is not operational: draft, submitted, validated and approved all stay blocked', async () => {
    for (const through of ['draft', 'submitted', 'validated', 'approved', 'scheduled'] as const) {
      const f = await flow({ through });
      const r = await ev('OP_NOACT', f.le);
      expect(r.decision).toBe('BLOCKED');
    }
  });
  it('a submitted value without a professional record cannot be marked validated, and approval before validation is refused', async () => {
    const f = await flow({ through: 'submitted' });
    expect(await code(h.svc.markValidated(A.recorder, f.id))).toBe('GUARD_FAILED/VALIDATION_MISSING');
    expect(await code(h.svc.approve(A.approver, f.id, 'TICKET-0002'))).toBe('GUARD_FAILED/TRANSITION_NOT_ALLOWED');
  });
});

describe('happy path and activation', () => {
  it('an ACTIVE validated version allows the operation without activation; the activated one needs the two-person activation', async () => {
    const f = await flow();
    const a = await ev('OP_NOACT', f.le); expect(a.decision).toBe('ALLOWED'); expect(a.values['x.legal']!.value).toEqual({ days: 30 });
    expect((await ev('OP_LEGAL', f.le)).failClosedReason).toBe('OPERATION_NOT_ACTIVATED');
    await activateOp(f.le);
    expect((await ev('OP_LEGAL', f.le)).decision).toBe('ALLOWED');
  });
  it('activation is refused while the parameters are not operational', async () => {
    const f = await flow({ through: 'approved' });
    const id = await h.svc.requestActivation(A.approver, { domain: 'GEN', operation: 'OP_LEGAL', country: 'EG', legalEntityId: f.le, ticketNo: 'TICKET-ACT-2' });
    expect(await code(h.svc.decideAction(A.approver2, id, 'APPROVE'))).toMatch(/^ACTIVATION_PARAMETERS_INACTIVE/);
  });
  it('the accountant path validates an ACCOUNTING parameter and a counsel record cannot', async () => {
    const f = await flow({ through: 'submitted', values: { 'x.acct': { any: 1 } } });
    expect(await code(h.svc.recordValidation(A.recorder, f.id, { keys: ['x.acct'], validatorKind: 'COUNSEL', validatorRef: 'VALIDATOR-0001', validFrom: iso(T0 - DAY), documentRefs: ['DOC-REF-0001'] }))).toBe('REFERENCE_INVALID');
    const ok = await flow({ values: { 'x.acct': { any: 1 } } });
    expect((await ev('OP_ACCT', ok.le)).decision).toBe('ALLOWED');
  });
  it('a structural parameter needs governance approval only', async () => {
    const f = await flow({ through: 'submitted', values: { 'x.struct': 1 } });
    expect(await code(h.svc.recordValidation(A.recorder, f.id, { keys: ['x.struct'], validatorKind: 'COUNSEL', validatorRef: 'VALIDATOR-0001', validFrom: iso(T0 - DAY), documentRefs: ['DOC-REF-0001'] }))).toBe('REFERENCE_INVALID');
  });
});

describe('unauthorised changes', () => {
  it('RBAC denies, agents never hold human roles, the system never authors', async () => {
    const d = { domain: 'GEN', country: 'EG', legalEntityId: uid(), effectiveFrom: iso(T0 + HOUR), reviewDueAt: iso(T0 + 90 * DAY) };
    expect(await code(h.svc.createDraft(A.reader, d))).toBe('FORBIDDEN');
    expect(await code(h.svc.createDraft({ ...A.author, kind: 'AGENT' }, d))).toBe('AGENT_NOT_ALLOWED');
    expect(await code(h.svc.createDraft(A.sys, d))).toBe('AGENT_NOT_ALLOWED');
    const f = await flow({ through: 'submitted' });
    expect(await code(h.svc.recordValidation({ ...A.recorder, kind: 'AGENT' }, f.id, { keys: ['x.legal'], validatorKind: 'COUNSEL', validatorRef: 'VALIDATOR-0001', validFrom: iso(T0 - DAY), documentRefs: ['DOC-REF-0001'] }))).toBe('AGENT_NOT_ALLOWED');
    expect(await code(h.svc.sweep(A.recorder))).toBe('AGENT_NOT_ALLOWED');
  });
  it('maker-checker: the author cannot validate or approve; approval needs a fresh step-up and a ticket; governance approval is not a validation', async () => {
    const f = await flow({ through: 'submitted' });
    const author2 = actor('u-author', 'recorder'); // same person id as the author, now holding the recorder role
    expect(await code(h.svc.recordValidation(author2, f.id, { keys: ['x.legal'], validatorKind: 'COUNSEL', validatorRef: 'VALIDATOR-0001', validFrom: iso(T0 - DAY), documentRefs: ['DOC-REF-0001'] }))).toBe('SAME_PERSON');
    const g = await flow({ through: 'validated' });
    expect(await code(h.svc.approve(actor('u-author', 'approver'), g.id, 'TICKET-0003'))).toBe('SAME_PERSON/SAME_PERSON');
    expect(await code(h.svc.approve(actor('u-counsel', 'approver'), g.id, 'TICKET-0003'))).toBe('SAME_PERSON/SAME_PERSON'); // the recorder cannot approve either
    expect(await code(h.svc.approve({ ...A.approver, mfaFresh: false }, g.id, 'TICKET-0003'))).toBe('GUARD_FAILED/MFA_REQUIRED');
    expect(await code(h.svc.approve(A.approver, g.id, ''))).toBe('GUARD_FAILED/TICKET_REQUIRED');
  });
  it('only the author edits a draft, and only a draft', async () => {
    const f = await flow({ through: 'draft', values: {} });
    expect(await code(h.svc.setValue(A.author2, f.id, 'x.legal', { days: 5 }))).toBe('FORBIDDEN');
    expect(await code(h.svc.setValue(A.author, f.id, 'x.legal', { days: -1 }))).toBe('VALUE_INVALID');
    expect(await code(h.svc.setValue(A.author, f.id, 'nope', 1))).toBe('KEY_UNKNOWN');
    await h.svc.setValue(A.author, f.id, 'x.legal', { days: 5 });
    await h.svc.submit(A.author, f.id);
    expect(await code(h.svc.setValue(A.author, f.id, 'x.legal', { days: 6 }))).toBe('NOT_DRAFT');
    await expect(h.pool.query(`UPDATE "CountryPolicyParameter" SET "valueJson" = '{"days":6}' WHERE "versionId" = $1 AND "key" = 'x.legal'`, [f.id])).rejects.toThrow(/immutable after DRAFT/);
  });
  it('references are opaque ids: opinion text, names and emails are refused; test evidence is refused by default', async () => {
    const f = await flow({ through: 'submitted' });
    const base = { keys: ['x.legal'], validatorKind: 'COUNSEL' as const, validFrom: iso(T0 - DAY) };
    expect(await code(h.svc.recordValidation(A.recorder, f.id, { ...base, validatorRef: 'VALIDATOR-0001', documentRefs: ['the opinion says it is fine'] }))).toBe('REFERENCE_INVALID');
    expect(await code(h.svc.recordValidation(A.recorder, f.id, { ...base, validatorRef: 'someone@example.com', documentRefs: ['DOC-REF-0001'] }))).toBe('REFERENCE_INVALID');
    expect(await code(h.svc.recordValidation(A.recorder, f.id, { ...base, validatorRef: 'VALIDATOR-0001', documentRefs: [] }))).toBe('REFERENCE_INVALID');
    expect(await code(h.svc.recordValidation(A.recorder, f.id, { ...base, validatorRef: 'VALIDATOR-0001', documentRefs: ['TEST-ONLY-0001'] }))).toBe('REFERENCE_INVALID');
  });
});

describe('country and tenant isolation', () => {
  it('a policy of one country never answers for another, an unknown country is a refusal, and a record cannot validate another country', async () => {
    const f = await flow({ country: 'EG' });
    expect((await ev('OP_NOACT', f.le, { country: 'EG' })).decision).toBe('ALLOWED');
    const sa = await ev('OP_NOACT', f.le, { country: 'SA' }); expect(sa.decision).toBe('BLOCKED'); expect(sa.reasonCodes[0]).toBe('POLICY_NOT_FOUND');
    const fr = await ev('OP_NOACT', f.le, { country: 'FR' }); expect(fr.reasonCodes[0]).toBe('COUNTRY_UNKNOWN');
    expect((await ev('OP_NOACT', f.le, { country: '' })).reasonCodes[0]).toBe('COUNTRY_UNKNOWN');
    const g = await flow({ through: 'submitted', country: 'SA' });
    await expect(h.pool.query(`INSERT INTO "CountryPolicyValidation" ("id","versionId","keys","validatorKind","validatorRef","country","outcome","validFrom","documentRefs","recordedBy","recordedAt") VALUES ('r-x',$1,ARRAY['x.legal'],'COUNSEL','VALIDATOR-0001','EG','VALIDATED',now(),ARRAY['DOC-REF-0001'],'u',now())`, [g.id])).rejects.toThrow(/never validates another country/);
  });
  it('legal-entity scope: another entity never sees it; a specific suspended value shadows the general one and never falls back', async () => {
    const general = await h.svc.createDraft(A.author, { domain: 'GEN', country: 'AE', effectiveFrom: iso(T0 + HOUR), reviewDueAt: iso(T0 + 90 * DAY), values: { 'x.legal': { days: 30 } } });
    await h.svc.submit(A.author, general.id);
    await h.svc.recordValidation(A.recorder, general.id, { keys: ['x.legal'], validatorKind: 'COUNSEL', validatorRef: 'VALIDATOR-0001', validFrom: iso(T0 - DAY), validUntil: iso(T0 + 400 * DAY), documentRefs: ['DOC-REF-0001'] });
    await h.svc.markValidated(A.recorder, general.id); await h.svc.approve(A.approver, general.id, 'TICKET-0001'); await h.svc.schedule(A.approver, general.id);
    const A1 = await flow({ country: 'AE', le: 'LE-A', values: { 'x.legal': { days: 7 } } });
    h.clock.set(iso(T0 + 2 * HOUR)); await h.svc.sweep(A.sys, { domain: 'GEN', country: 'AE' });
    expect((await ev('OP_NOACT', 'LE-B', { country: 'AE' })).values['x.legal']!.value).toEqual({ days: 30 });
    expect((await ev('OP_NOACT', 'LE-A', { country: 'AE' })).values['x.legal']!.value).toEqual({ days: 7 });
    await h.svc.suspend(A.suspender, A1.id, 'INCIDENT');
    const r = await ev('OP_NOACT', 'LE-A', { country: 'AE' });
    expect(r.decision).toBe('BLOCKED'); expect(r.values).toEqual({});
    expect((await ev('OP_NOACT', 'LE-B', { country: 'AE' })).decision).toBe('ALLOWED');
  });
  it('the admin API honours the actor scope: a staff member scoped to SA cannot touch EG', async () => {
    const f = await flow({ through: 'submitted' });
    expect(await code(h.svc.suspend({ ...A.suspender, countries: ['SA'] }, f.id, 'X'))).toBe('FORBIDDEN');
    expect(await code(h.svc.createDraft({ ...A.author, countries: ['SA'] }, { domain: 'GEN', country: 'EG', effectiveFrom: iso(T0 + HOUR), reviewDueAt: iso(T0 + DAY) }))).toBe('FORBIDDEN');
    expect(await code(h.svc.createDraft({ ...A.author, legalEntityIds: ['LE-ONLY'] }, { domain: 'GEN', country: 'EG', legalEntityId: 'LE-OTHER', effectiveFrom: iso(T0 + HOUR), reviewDueAt: iso(T0 + DAY) }))).toBe('FORBIDDEN');
  });
});

describe('time: future-dated, expired, late scheduler', () => {
  it('future dated: not yet effective, then effective at the instant, with or without a scheduler run', async () => {
    const f = await flow({ through: 'scheduled', from: T0 + 10 * HOUR });
    expect((await ev('OP_NOACT', f.le)).activation).toBe('INACTIVE_NOT_YET_EFFECTIVE');
    h.clock.set(iso(T0 + 10 * HOUR));
    expect((await ev('OP_NOACT', f.le)).decision).toBe('ALLOWED'); // lazy: no sweep ran
    h.clock.set(iso(T0 + 30 * HOUR)); await h.svc.sweep(A.sys, { domain: 'GEN' }); // a LATE sweep
    expect((await ev('OP_NOACT', f.le, { asOf: iso(T0 + 10 * HOUR + 1) })).decision).toBe('ALLOWED'); // the answer for an earlier instant is unchanged
    expect((await h.svc.view(f.id)).loggedState).toBe('ACTIVE');
  });
  it('expired: blocked at effectiveTo even if no scheduler ran, then logged EXPIRED by the sweep', async () => {
    const f = await flow({ to: T0 + 5 * DAY });
    expect((await ev('OP_NOACT', f.le)).decision).toBe('ALLOWED');
    h.clock.set(iso(T0 + 5 * DAY)); expect((await ev('OP_NOACT', f.le)).activation).toBe('INACTIVE_EXPIRED');
    const s = await h.svc.sweep(A.sys, { domain: 'GEN' }); expect(s.expired).toContain(f.id);
    expect((await h.svc.view(f.id)).loggedState).toBe('EXPIRED');
    expect((await h.svc.sweep(A.sys, { domain: 'GEN' })).expired).not.toContain(f.id); // idempotent
  });
  it('a validity window that ends blocks the parameter at that instant; an overdue review alerts once and does not block', async () => {
    const f = await flow({ validUntil: T0 + 2 * DAY, reviewDays: 1 });
    h.clock.set(iso(T0 + DAY + HOUR));
    const r = await ev('OP_NOACT', f.le); expect(r.decision).toBe('ALLOWED'); expect(r.reasonCodes).toContain('REVIEW_OVERDUE_ALERT');
    expect((await h.svc.sweep(A.sys, { domain: 'GEN' })).reviewOverdue).toContain(f.id);
    expect((await h.svc.sweep(A.sys, { domain: 'GEN' })).reviewOverdue).not.toContain(f.id);
    h.clock.set(iso(T0 + 2 * DAY)); expect((await ev('OP_NOACT', f.le)).decision).toBe('BLOCKED');
  });
});

describe('revocation, suspension, parameter level', () => {
  it('revoking the validation blocks the dependent operation at once; another operation is unaffected; history is unchanged', async () => {
    const f = await flow({ values: { 'x.legal': { days: 30 }, 'x.legal2': { z: 1 } } });
    const before = await ev('OP_NOACT', f.le); const rec = (await h.svc.view(f.id)).records[0]!;
    h.clock.add(HOUR);
    await h.svc.revokeValidation(A.recorder, rec.id, 'COUNSEL_WITHDREW');
    h.clock.add(1000);
    expect((await ev('OP_NOACT', f.le)).decision).toBe('BLOCKED');
    const again = await ev('OP_NOACT', f.le, { asOf: before.asOf }); expect(again.evaluationId).toBe(before.evaluationId); expect(again.decision).toBe('ALLOWED');
    expect(await code(h.svc.revokeValidation(A.recorder, rec.id, 'AGAIN'))).toMatch(/GUARD_FAILED/);
  });
  it('suspending one parameter stops only the operations that list it; resuming needs two people', async () => {
    const f = await flow({ values: { 'x.legal': { days: 30 }, 'x.legal2': { z: 1 } } });
    await h.svc.suspendParameter(A.suspender, f.id, 'x.legal', 'INCIDENT');
    const a = await ev('OP_NOACT', f.le); expect(a.decision).toBe('BLOCKED'); expect(a.reasonCodes[0]).toBe('PARAMETER_SUSPENDED');
    expect((await ev('OP_OTHER', f.le)).decision).toBe('ALLOWED');
    const id = await h.svc.requestParameterResume(A.approver, f.id, 'x.legal', 'FIXED');
    expect(await code(h.svc.decideAction(A.approver, id, 'APPROVE'))).toBe('SAME_PERSON');
    expect(await code(h.svc.decideAction({ ...A.approver2, mfaFresh: false }, id, 'APPROVE'))).toBe('GUARD_FAILED/MFA_REQUIRED');
    await h.svc.decideAction(A.approver2, id, 'APPROVE');
    expect((await ev('OP_NOACT', f.le)).decision).toBe('ALLOWED');
  });
  it('version suspend by one person, resume by two, and a stale or repeated decision is refused', async () => {
    const f = await flow();
    await h.svc.suspend(A.suspender, f.id, 'INCIDENT');
    expect((await ev('OP_NOACT', f.le)).activation).toBe('INACTIVE_SUSPENDED');
    const id = await h.svc.requestResume(A.approver, f.id, 'FIXED', 'resume-key-1');
    expect(await h.svc.requestResume(A.approver, f.id, 'FIXED', 'resume-key-1')).toBe(id); // idempotent
    expect(await code(h.svc.requestResume(A.approver, f.id, 'FIXED'))).toMatch(/ACTION_ALREADY_PENDING/);
    await h.svc.decideAction(A.approver2, id, 'APPROVE');
    expect(await code(h.svc.decideAction(A.approver2, id, 'APPROVE'))).toBe('ACTION_NOT_PENDING');
    expect((await ev('OP_NOACT', f.le)).decision).toBe('ALLOWED');
  });
  it('an activated operation closes when its parameters stop being operational, and re-activation needs two people again', async () => {
    const f = await flow(); await activateOp(f.le);
    expect((await ev('OP_LEGAL', f.le)).decision).toBe('ALLOWED');
    await h.svc.suspend(A.suspender, f.id, 'INCIDENT');
    expect((await h.svc.sweep(A.sys, { domain: 'GEN' })).activationsClosed.join()).toContain('OP_LEGAL');
    const id = await h.svc.requestResume(A.approver, f.id, 'FIXED'); await h.svc.decideAction(A.approver2, id, 'APPROVE');
    expect((await ev('OP_LEGAL', f.le)).failClosedReason).toBe('OPERATION_NOT_ACTIVATED');
    await activateOp(f.le); expect((await ev('OP_LEGAL', f.le)).decision).toBe('ALLOWED');
    await h.svc.suspendActivation(A.suspender, { domain: 'GEN', operation: 'OP_LEGAL', country: 'EG', legalEntityId: f.le }, 'HALT');
    expect((await ev('OP_LEGAL', f.le)).decision).toBe('BLOCKED');
  });
});

describe('conflicting versions and succession', () => {
  it('scheduling a version that overlaps an active or scheduled one is refused, so two operational versions can never coexist', async () => {
    const le = uid();
    const v1 = await flow({ le });
    const v2 = await flow({ le, through: 'approved', from: h.clock.now.getTime() + 2 * HOUR });
    expect(await code(h.svc.schedule(A.approver, v2.id))).toBe('GUARD_FAILED/VERSION_CONFLICT');
    expect((await h.svc.view(v1.id)).state).toBe('ACTIVE');
    expect((await h.svc.view(v2.id)).state).toBe('APPROVED');
  });
  it('a successor that starts exactly where the predecessor ends supersedes it with no gap and no overlap', async () => {
    const le = uid(); const t = h.clock.now.getTime();
    const v1 = await flow({ le, to: t + 5 * DAY, values: { 'x.legal': { days: 10 } } });
    h.clock.set(iso(t + 2 * HOUR));
    const v2 = await flow({ le, from: t + 5 * DAY, through: 'scheduled', values: { 'x.legal': { days: 20 } } });
    expect((await ev('OP_NOACT', le)).values['x.legal']!.value).toEqual({ days: 10 });
    h.clock.set(iso(t + 5 * DAY)); const s = await h.svc.sweep(A.sys, { domain: 'GEN' });
    expect(s.activated).toContain(v2.id); expect(s.superseded).toContain(v1.id);
    expect((await ev('OP_NOACT', le)).values['x.legal']!.value).toEqual({ days: 20 });
    expect((await ev('OP_NOACT', le, { asOf: iso(t + 5 * DAY - 1) })).values['x.legal']!.value).toEqual({ days: 10 }); // historical
    expect((await h.svc.view(v1.id)).loggedState).toBe('SUPERSEDED');
  });
});

describe('audit integrity, immutability, historical reproducibility', () => {
  it('logs are append-only and tamper-evident; content is fixed after DRAFT', async () => {
    const f = await flow(); const setId = (await h.svc.view(f.id)).setId;
    expect(await h.svc.verifyIntegrity(setId)).toEqual({ ok: true, problems: [] });
    await expect(h.pool.query(`UPDATE "CountryPolicyEvent" SET "actorId" = 'x' WHERE "versionId" = $1`, [f.id])).rejects.toThrow(/append-only/);
    await expect(h.pool.query(`DELETE FROM "CountryPolicyAudit"`)).rejects.toThrow(/append-only/);
    await expect(h.pool.query(`TRUNCATE "CountryPolicyAudit"`)).rejects.toThrow(/append-only/);
    await expect(h.pool.query(`UPDATE "CountryPolicyVersion" SET "effectiveFrom" = now() WHERE "id" = $1`, [f.id])).rejects.toThrow(/immutable after DRAFT/);
    await expect(h.pool.query(`DELETE FROM "CountryPolicyVersion" WHERE "id" = $1`, [f.id])).rejects.toThrow(/never deleted/);
    // a superuser who disables the trigger and edits history is caught by the chains
    const c = await h.pool.connect();
    try {
      await c.query(`ALTER TABLE "CountryPolicyAudit" DISABLE TRIGGER "CountryPolicyAudit_append_only"`);
      await c.query(`UPDATE "CountryPolicyAudit" SET "actorId" = 'forged' WHERE "chainKey" = $1 AND "seq" = 1`, [`SET:${setId}`]);
      await c.query(`ALTER TABLE "CountryPolicyAudit" ENABLE TRIGGER "CountryPolicyAudit_append_only"`);
      await c.query(`ALTER TABLE "CountryPolicyEvent" DISABLE TRIGGER "CountryPolicyEvent_append_only"`);
      await c.query(`UPDATE "CountryPolicyEvent" SET "actorId" = 'forged' WHERE "versionId" = $1 AND "seq" = 1`, [f.id]);
      await c.query(`ALTER TABLE "CountryPolicyEvent" ENABLE TRIGGER "CountryPolicyEvent_append_only"`);
    } finally { c.release(); }
    const r = await h.svc.verifyIntegrity(setId);
    expect(r.ok).toBe(false); expect(r.problems.join()).toMatch(/AUDIT_CHAIN:1:HASH/); expect(r.problems.join()).toMatch(/EVENT_CHAIN/);
  });
  it('a decision resolves the policy in force at its instant, whatever happened later', async () => {
    const f = await flow(); await activateOp(f.le);
    const decided = h.clock.now.toISOString();
    const original = await ev('OP_LEGAL', f.le);
    h.clock.add(DAY);
    await h.svc.suspend(A.suspender, f.id, 'INCIDENT');
    await h.svc.revokeValidation(A.recorder, (await h.svc.view(f.id)).records[0]!.id, 'COUNSEL_WITHDREW');
    h.clock.add(DAY);
    expect((await ev('OP_LEGAL', f.le)).decision).toBe('BLOCKED');
    const replay = await ev('OP_LEGAL', f.le, { asOf: decided });
    expect(replay.evaluationId).toBe(original.evaluationId); expect(replay.decision).toBe('ALLOWED'); expect(replay.policyVersions).toEqual(original.policyVersions);
  });
});

describe('idempotency and concurrency', () => {
  it('the same idempotency key returns the same draft; a different request under that key is a conflict', async () => {
    const le = uid(); const d: CreateDraftInput = { domain: 'GEN', country: 'EG', legalEntityId: le, effectiveFrom: iso(T0 + HOUR), reviewDueAt: iso(T0 + 90 * DAY), idempotencyKey: `idem-${le}` };
    const a = await h.svc.createDraft(A.author, d); const b = await h.svc.createDraft(A.author, d);
    expect(b.id).toBe(a.id);
    expect(await code(h.svc.createDraft(A.author, { ...d, effectiveFrom: iso(T0 + 2 * HOUR) }))).toBe('IDEMPOTENCY_CONFLICT');
  });
  it('ten concurrent drafts for one scope make one set and ten distinct version numbers', async () => {
    const le = uid();
    const out = await Promise.all(Array.from({ length: 10 }, () => h.svc.createDraft(A.author, { domain: 'GEN', country: 'EG', legalEntityId: le, effectiveFrom: iso(T0 + HOUR), reviewDueAt: iso(T0 + DAY) })));
    expect(new Set(out.map((o) => o.setId)).size).toBe(1);
    expect(out.map((o) => o.versionNo).sort((x, y) => x - y)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
  });
  it('concurrent sweeps activate once; concurrent decisions on one action execute once', async () => {
    const f = await flow({ through: 'scheduled' }); h.clock.set(iso(f.from));
    await Promise.all([1, 2, 3, 4].map(() => h.svc.sweep(A.sys, { domain: 'GEN' })));
    const ev1 = (await h.pool.query(`SELECT count(*)::int AS n FROM "CountryPolicyEvent" WHERE "versionId" = $1 AND "event" = 'ACTIVATE'`, [f.id])).rows[0].n;
    expect(ev1).toBe(1);
    await h.svc.suspend(A.suspender, f.id, 'INCIDENT');
    const id = await h.svc.requestResume(A.approver, f.id, 'FIXED');
    const res = await Promise.all([h.svc.decideAction(A.approver2, id, 'APPROVE'), h.svc.decideAction(actor('u-approver3', 'approver2'), id, 'APPROVE')].map((p) => code(p)));
    expect(res.filter((r) => r === 'NO_ERROR')).toHaveLength(1); expect(res.filter((r) => r === 'ACTION_NOT_PENDING')).toHaveLength(1);
    expect(await h.svc.verifyIntegrity((await h.svc.view(f.id)).setId)).toEqual({ ok: true, problems: [] });
  });
});

describe('the store is unavailable', () => {
  it('a gated operation fails closed; always-available and not-offered never read the store', async () => {
    const broken = new (h.svc.constructor as any)({ db: { query: async () => { throw new Error('down'); }, transaction: async () => { throw new Error('down'); } }, core: (h.svc as any).core, registries: { GEN: GENERIC_REGISTRY }, clock: () => h.clock.now });
    const g = await broken.evaluate('GEN', { operation: 'OP_NOACT', country: 'EG' }); expect(g.decision).toBe('BLOCKED'); expect(g.failClosedReason).toBe('STORE_UNAVAILABLE');
    expect((await broken.evaluate('GEN', { operation: 'OP_FREE', country: 'EG' })).decision).toBe('ALWAYS_AVAILABLE');
    expect((await broken.evaluate('GEN', { operation: 'OP_NEVER', country: 'EG' })).decision).toBe('NOT_OFFERED');
  });
});
