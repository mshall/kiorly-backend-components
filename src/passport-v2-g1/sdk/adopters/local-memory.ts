import type { LocalPatient, LocalProductPort } from './common';

/** Seeded synthetic patients, per organisation. Shared by the fixture adopters; each product subclass adds its own shape. */
export interface SeedPatient { localRecordNo: string; subjectRef: string; displayName: string; phone: string }
export const SANDBOX_ORGS = { A: 'org_sandbox_a', B: 'org_sandbox_b' } as const;
export const seed = (prefix: string): Record<string, SeedPatient[]> => ({
  [SANDBOX_ORGS.A]: [
    { localRecordNo: `${prefix}-0001`, subjectRef: 'sub_sandbox_001', displayName: 'Sample Patient One', phone: '+201000000001' },
    { localRecordNo: `${prefix}-0002`, subjectRef: 'sub_sandbox_002', displayName: 'Sample Patient Two', phone: '+201000000002' },
  ],
  [SANDBOX_ORGS.B]: [{ localRecordNo: `${prefix}-0001`, subjectRef: 'sub_sandbox_003', displayName: 'Other Tenant Patient', phone: '+201000000003' }],
});

export abstract class MemoryLocal implements LocalProductPort {
  abstract readonly namespace: string;
  protected patients = new Map<string, LocalPatient[]>();
  protected docs = new Map<string, { kind: string; clinical: boolean }>();
  protected refs = new Set<string>();
  protected invoices = new Set<string>();
  protected seq = 100;
  constructor(protected prefix: string) { for (const [org, list] of Object.entries(seed(prefix))) this.patients.set(org, list.map((p) => ({ ...p }))); }
  search(orgRef: string, id: Record<string, unknown>, o: { anonymousAllowed: boolean }): LocalPatient[] {
    const list = this.patients.get(orgRef) ?? [];
    const hit = list.filter((p) => !p.anonymous && ((id.phone && p.phone === id.phone) || (id.localRecordNo && p.localRecordNo === id.localRecordNo) || (id.name && p.displayName.toLowerCase().includes(String(id.name).toLowerCase())) || (id.passportCode && p.subjectRef === id.passportCode)));
    return hit.length || !o.anonymousAllowed ? hit : this.walkIn(orgRef);
  }
  protected walkIn(_org: string): LocalPatient[] { return []; }
  register(orgRef: string, i: Record<string, unknown>): LocalPatient {
    const p: LocalPatient = { localRecordNo: typeof i.localRecordNo === 'string' ? i.localRecordNo : `${this.prefix}-${++this.seq}`, displayName: String(i.name), phone: typeof i.phone === 'string' ? i.phone : undefined, anonymous: i.anonymous === true };
    const l = this.patients.get(orgRef) ?? []; l.push(p); this.patients.set(orgRef, l); return p;
  }
  requiredFor(_ctx: string, _i: Record<string, unknown>): string[] { return []; }
  addRef(orgRef: string, ref: string) { this.refs.add(`${orgRef}|${ref}`); }
  referenceKnown(orgRef: string, ref: string) { return this.refs.has(`${orgRef}|${ref}`); }
  addDoc(orgRef: string, subjectRef: string, id: string, kind: string, clinical: boolean) { this.docs.set(`${orgRef}|${subjectRef}|${id}`, { kind, clinical }); }
  document(orgRef: string, subjectRef: string, id: string) { return this.docs.get(`${orgRef}|${subjectRef}|${id}`) ?? null; }
  addInvoice(orgRef: string, ref: string) { this.invoices.add(`${orgRef}|${ref}`); }
  invoiceKnown(orgRef: string, ref: string) { return this.invoices.has(`${orgRef}|${ref}`); }
  mayRelease(persona: string, doc: { kind: string; clinical: boolean }): boolean {
    if (!doc.clinical) return ['RECEPTION', 'CASHIER', 'PHARMACIST', 'CLINICIAN', 'ADMIN', 'BRANCH_MANAGER'].includes(persona);
    return persona === 'CLINICIAN' || persona === 'PHARMACIST' || persona === 'ADMIN';
  }
}
