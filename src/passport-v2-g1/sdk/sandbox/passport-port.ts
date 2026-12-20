import { PassportSdkError } from '../errors';

/**
 * Sandbox Passport side: in-memory, tenant-scoped, deterministic, synthetic. It stands in for ps-02 identity, ps-04 consent and ps-03 portal in fixtures.
 * Nothing here sends a message, charges a card or touches a real record. The production implementation of this PORT is the existing Passport services.
 */
export interface Grant { id: string; orgRef: string; subjectRef: string; scopes: string[]; status: 'ACTIVE' | 'REVOKED'; purpose: string }
export interface ConsentRequest { id: string; orgRef: string; subjectRef: string; purpose: string; scopes: string[]; status: 'PENDING' | 'GRANTED' | 'DENIED' | 'EXPIRED' }
export interface Conflict { id: string; orgRef: string; subjectRefs: string[]; status: 'OPEN' | 'RESOLVED' | 'ESCALATED'; openedBy: string }

export class SandboxPassportPort {
  private n = 0;
  private subjects = new Set<string>();
  links = new Map<string, { id: string; orgRef: string; subjectRef: string; localRecordNo: string; status: 'LINKED' | 'PENDING_REVIEW' | 'UNLINKED' }>();
  consentRequests = new Map<string, ConsentRequest>();
  grants = new Map<string, Grant>();
  conflicts = new Map<string, Conflict>();
  qr = new Map<string, { id: string; orgRef: string; kind: string; expiresAt: number; used: boolean }>();
  verifications = new Map<string, { id: string; orgRef: string; subjectRef: string; status: string }>();
  invitations: { id: string; orgRef: string; subjectRef: string; channel: string; status: string }[] = [];
  /** Test sink: recorded, never delivered. */
  sink: { kind: 'invitation' | 'portal'; orgRef: string; subjectRef: string }[] = [];
  familyEpoch = new Map<string, number>();
  constructor(private now: () => number = Date.now) {}
  id(p: string): string { return `${p}_${(++this.n).toString().padStart(6, '0')}`; }
  nowIso(): string { return new Date(this.now()).toISOString(); }
  ensureSubject(ref: string): void { this.subjects.add(ref); }
  hasSubject(ref: string): boolean { return this.subjects.has(ref); }
  /** Tenant isolation: another organisation's link and a missing one are indistinguishable. */
  linkFor(orgRef: string, subjectRef: string) { return [...this.links.values()].find((l) => l.orgRef === orgRef && l.subjectRef === subjectRef && l.status !== 'UNLINKED'); }
  requireLinked(orgRef: string, subjectRef: string) { const l = this.linkFor(orgRef, subjectRef); if (!l) throw new PassportSdkError('NOT_FOUND'); return l; }
  link(orgRef: string, subjectRef: string, localRecordNo: string, assurance: string) {
    if (!this.subjects.has(subjectRef)) throw new PassportSdkError('NOT_FOUND');
    const clash = [...this.links.values()].find((l) => l.orgRef === orgRef && l.localRecordNo === localRecordNo && l.status !== 'UNLINKED' && l.subjectRef !== subjectRef);
    if (clash) { this.openConflict(orgRef, [clash.subjectRef, subjectRef], 'system'); throw new PassportSdkError('IDENTITY_CONFLICT'); }
    const ex = this.linkFor(orgRef, subjectRef);
    if (ex) throw new PassportSdkError('ALREADY_LINKED', { details: { id: ex.id } });
    const l = { id: this.id('lnk'), orgRef, subjectRef, localRecordNo, status: (assurance === 'SUBSTANTIAL' ? 'LINKED' : 'PENDING_REVIEW') as 'LINKED' | 'PENDING_REVIEW' };
    this.links.set(l.id, l); return l;
  }
  openConflict(orgRef: string, subjectRefs: string[], openedBy: string): Conflict { const c: Conflict = { id: this.id('cfl'), orgRef, subjectRefs, status: 'OPEN', openedBy }; this.conflicts.set(c.id, c); return c; }
  requestConsent(orgRef: string, subjectRef: string, purpose: string, scopes: string[]): ConsentRequest {
    this.requireLinked(orgRef, subjectRef);
    const r: ConsentRequest = { id: this.id('crq'), orgRef, subjectRef, purpose, scopes, status: 'PENDING' }; this.consentRequests.set(r.id, r); return r;
  }
  /** Stands in for the patient's own decision on their own device. */
  patientDecides(requestId: string, approve: boolean): void {
    const r = this.consentRequests.get(requestId); if (!r || r.status !== 'PENDING') throw new PassportSdkError('NOT_FOUND');
    r.status = approve ? 'GRANTED' : 'DENIED';
    if (approve) this.grants.set(r.id, { id: r.id, orgRef: r.orgRef, subjectRef: r.subjectRef, scopes: r.scopes, status: 'ACTIVE', purpose: r.purpose });
  }
  revokeAll(subjectRef: string): void { for (const g of this.grants.values()) if (g.subjectRef === subjectRef) g.status = 'REVOKED'; this.familyEpoch.set(subjectRef, (this.familyEpoch.get(subjectRef) ?? 1) + 1); }
  grantState(orgRef: string, subjectRef: string, scope: string): 'ALLOW' | 'NO_GRANT' | 'REVOKED' {
    const gs = [...this.grants.values()].filter((g) => g.orgRef === orgRef && g.subjectRef === subjectRef && g.scopes.includes(scope));
    if (gs.some((g) => g.status === 'ACTIVE')) return 'ALLOW';
    return gs.length ? 'REVOKED' : 'NO_GRANT';
  }
  issueQr(orgRef: string, kind: string, ttlMs = 120_000): string { const id = this.id('qrc'); this.qr.set(id, { id, orgRef, kind, expiresAt: this.now() + ttlMs, used: false }); return id; }
  /** Neutral failure for unknown, expired, foreign-tenant or wrong-kind codes. Scanning does not consume the code. */
  scan(orgRef: string, code: string, expectedKind?: string) {
    const q = this.qr.get(code);
    if (!q || q.orgRef !== orgRef || q.used || q.expiresAt < this.now() || (expectedKind && q.kind !== expectedKind)) throw new PassportSdkError('QR_INVALID');
    return q;
  }
  epoch(subjectRef: string): number { return this.familyEpoch.get(subjectRef) ?? 1; }
}
