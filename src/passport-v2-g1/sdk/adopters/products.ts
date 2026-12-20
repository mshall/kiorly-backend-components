import type { LocalPatient } from './common';
import { capabilities, excluded } from './common';
import { MemoryLocal, SANDBOX_ORGS } from './local-memory';
import { defineProductAdapter } from '../../starter/starter-adapter';
import type { ProductAdapter, SandboxFixtures } from '../adapter';
import type { SandboxPassportPort } from '../sandbox/passport-port';

/** Pharmacy: sale and receipt centred. Anonymous sale is allowed; the reference is a receipt number; no clinical documents are authored. */
export class PharmacyLocal extends MemoryLocal {
  readonly namespace = 'pharmacy.customer';
  constructor() { super('PH'); this.addRef(SANDBOX_ORGS.A, 'RCP-1'); this.addInvoice(SANDBOX_ORGS.A, 'RCP-1'); }
  protected override walkIn(org: string): LocalPatient[] { return [{ localRecordNo: `WALKIN-${org}`, displayName: 'Walk-in customer', anonymous: true }]; }
}
/** Lab: order and specimen centred. A specimen id is mandatory for the SPECIMEN context; a technician cannot release a result. */
export class LabLocal extends MemoryLocal {
  readonly namespace = 'lab.patient';
  constructor() { super('LB'); this.addRef(SANDBOX_ORGS.A, 'SPEC-1'); this.addInvoice(SANDBOX_ORGS.A, 'ORD-1'); this.addDoc(SANDBOX_ORGS.A, 'sub_sandbox_001', 'doc-1', 'LAB_RESULT', true); }
  override requiredFor(ctx: string, i: Record<string, unknown>): string[] { return ctx === 'SPECIMEN' && !i.localRecordNo ? ['localRecordNo'] : []; }
  override mayRelease(persona: string, doc: { kind: string; clinical: boolean }): boolean { return persona === 'CLINICIAN' || (!doc.clinical && persona !== 'TECHNICIAN'); }
}
export class ClinicLocal extends MemoryLocal {
  readonly namespace = 'clinic.mrn';
  constructor() { super('CL'); this.addRef(SANDBOX_ORGS.A, 'APPT-1'); this.addInvoice(SANDBOX_ORGS.A, 'INV-1'); this.addDoc(SANDBOX_ORGS.A, 'sub_sandbox_001', 'doc-1', 'SUMMARY', true); }
}
export class DentalLocal extends MemoryLocal {
  readonly namespace = 'dental.chart';
  constructor() { super('DN'); this.addRef(SANDBOX_ORGS.A, 'APPT-1'); this.addInvoice(SANDBOX_ORGS.A, 'INV-1'); this.addDoc(SANDBOX_ORGS.A, 'sub_sandbox_001', 'doc-1', 'SUMMARY', true); }
}
export class RadiologyLocal extends MemoryLocal {
  readonly namespace = 'radiology.accession';
  constructor() { super('RD'); this.addRef(SANDBOX_ORGS.A, 'ACC-1'); this.addInvoice(SANDBOX_ORGS.A, 'INV-1'); this.addDoc(SANDBOX_ORGS.A, 'sub_sandbox_001', 'doc-1', 'IMAGING_REPORT', true); }
  override requiredFor(ctx: string, i: Record<string, unknown>): string[] { return ctx === 'STUDY' && !i.localRecordNo ? ['localRecordNo'] : []; }
  override mayRelease(persona: string, doc: { kind: string; clinical: boolean }): boolean { return persona === 'CLINICIAN' || (!doc.clinical && persona !== 'TECHNICIAN'); }
}
export class NursingLocal extends MemoryLocal {
  readonly namespace = 'nursing.visit';
  constructor() { super('NR'); this.addRef(SANDBOX_ORGS.A, 'VISIT-1'); this.addInvoice(SANDBOX_ORGS.A, 'INV-1'); }
}
/** Disposable seventh vertical (optical shop). Exists only in fixtures: no schema, no deployment, no auth code. */
export class OpticalLocal extends MemoryLocal {
  readonly namespace = 'optical.customer';
  constructor() { super('OP'); this.addRef(SANDBOX_ORGS.A, 'FIT-1'); this.addInvoice(SANDBOX_ORGS.A, 'INV-1'); }
}

type Local = PharmacyLocal | LabLocal | ClinicLocal | DentalLocal | RadiologyLocal | NursingLocal | OpticalLocal;
const docsExcluded = (why: string) => ({ requestDocument: excluded(why, 'adopter profile, product owner review pending'), releaseDocument: excluded(why, 'adopter profile, product owner review pending') });
const make = (product: string, local: Local, pp: SandboxPassportPort, unsupported: Parameters<typeof capabilities>[0], owner: string, fx: SandboxFixtures): ProductAdapter =>
  defineProductAdapter({ product, local, passport: pp, unsupported, owner, fixtures: fx, evidenceBase: `_docs/kiorly-passport-scale/v2/g1/adopters/${product.toLowerCase()}` });
export const createPharmacyAdapter = (pp: SandboxPassportPort, local = new PharmacyLocal()) => ({ adapter: make('PHARMACY', local, pp, docsExcluded('Pharmacy authors no clinical documents; dispensing records stay receipts'), 'pharmacy-product-owner', { arrivalReference: 'RCP-1', invoiceRef: 'RCP-1', registerContext: 'SALE' }), local });
export const createLabAdapter = (pp: SandboxPassportPort, local = new LabLocal()) => ({ adapter: make('LAB', local, pp, {}, 'lab-product-owner', { arrivalReference: 'SPEC-1', invoiceRef: 'ORD-1', documentId: 'doc-1', documentSubject: 'sub_sandbox_001', documentKind: 'LAB_RESULT', registerContext: 'SPECIMEN', registerExtra: { localRecordNo: 'LB-SPEC-9' } }), local });
export const createClinicAdapter = (pp: SandboxPassportPort, local = new ClinicLocal()) => ({ adapter: make('CLINIC', local, pp, {}, 'clinic-product-owner', { arrivalReference: 'APPT-1', invoiceRef: 'INV-1', documentId: 'doc-1', documentSubject: 'sub_sandbox_001', documentKind: 'SUMMARY', registerContext: 'VISIT' }), local });
export const createDentalAdapter = (pp: SandboxPassportPort, local = new DentalLocal()) => ({ adapter: make('DENTAL', local, pp, {}, 'dental-product-owner', { arrivalReference: 'APPT-1', invoiceRef: 'INV-1', documentId: 'doc-1', documentSubject: 'sub_sandbox_001', documentKind: 'SUMMARY', registerContext: 'VISIT' }), local });
export const createRadiologyAdapter = (pp: SandboxPassportPort, local = new RadiologyLocal()) => ({ adapter: make('RADIOLOGY', local, pp, {}, 'radiology-product-owner', { arrivalReference: 'ACC-1', invoiceRef: 'INV-1', documentId: 'doc-1', documentSubject: 'sub_sandbox_001', documentKind: 'IMAGING_REPORT', registerContext: 'STUDY', registerExtra: { localRecordNo: 'RD-ACC-9' } }), local });
export const createNursingAdapter = (pp: SandboxPassportPort, local = new NursingLocal()) => ({ adapter: make('NURSING', local, pp, docsExcluded('Home nursing notes stay in the clinical record; patient summaries are issued by Clinic'), 'nursing-product-owner', { arrivalReference: 'VISIT-1', invoiceRef: 'INV-1', registerContext: 'HOME_VISIT' }), local });
export const createOpticalAdapter = (pp: SandboxPassportPort, local = new OpticalLocal()) => ({ adapter: make('OPTICAL_DISPOSABLE', local, pp, docsExcluded('Optical retail holds no medical documents'), 'future-vertical-owner', { arrivalReference: 'FIT-1', invoiceRef: 'INV-1', registerContext: 'SALE' }), local });

/** Seed Passport-side synthetic subjects and the local links for one adopter. */
export function seedSandbox(pp: SandboxPassportPort): void {
  for (const s of ['sub_sandbox_001', 'sub_sandbox_002', 'sub_sandbox_003']) pp.ensureSubject(s);
  pp.link(SANDBOX_ORGS.A, 'sub_sandbox_001', 'X-0001', 'SUBSTANTIAL');
  pp.link(SANDBOX_ORGS.A, 'sub_sandbox_002', 'X-0002', 'SUBSTANTIAL');
  pp.link(SANDBOX_ORGS.B, 'sub_sandbox_003', 'X-0001', 'SUBSTANTIAL');
}
export const ADOPTERS = { PHARMACY: createPharmacyAdapter, LAB: createLabAdapter, CLINIC: createClinicAdapter, DENTAL: createDentalAdapter, RADIOLOGY: createRadiologyAdapter, NURSING: createNursingAdapter } as const;
