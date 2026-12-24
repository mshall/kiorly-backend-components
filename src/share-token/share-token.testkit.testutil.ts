import type { AuditSink, GrantRecord, RecipientVerifier, RevokeReason, ShareAuditEvent, ShareAuthorizer, ShareRecord, ShareStore } from './types';

/** Offline fakes for the share-token module. SYNTHETIC data only. */
export class FakeClock { constructor(public t = 1_800_000_000_000) {} now = () => this.t; advance(ms: number) { this.t += ms; } }

/** Deterministic byte source (counter based) so ids and codes are reproducible in tests. */
export const seededBytes = (seed = 1) => { let c = seed; return (n: number): Buffer => { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) { c = (c * 1103515245 + 12345) & 0x7fffffff; b[i] = (c >>> 16) & 0xff; } return b; }; };

export class MemoryShareStore implements ShareStore {
  readonly shares = new Map<string, ShareRecord>();
  readonly grants = new Map<string, GrantRecord>();
  fail = false;
  private chk() { if (this.fail) throw new Error('store down'); }
  async insertShare(r: ShareRecord) { this.chk(); if (this.shares.has(r.shareId)) throw new Error('duplicate'); this.shares.set(r.shareId, { ...r }); }
  async getShare(id: string) { this.chk(); const s = this.shares.get(id); return s ? { ...s } : null; }
  async revokeShare(id: string, tenantId: string, at: number, reason: RevokeReason) {
    this.chk(); const s = this.shares.get(id);
    if (!s || s.tenantId !== tenantId) return null;
    if (s.revokedAt === null) { s.revokedAt = at; s.revokedReason = reason; }
    return { ...s };
  }
  async recordFailedAttempt(id: string) { this.chk(); const s = this.shares.get(id)!; s.failedAttempts += 1; return s.failedAttempts; }
  async tryConsumeAccess(id: string, now: number) {
    this.chk(); const s = this.shares.get(id);
    if (!s || s.revokedAt !== null || now >= s.expiresAt || s.accessCount >= s.maxAccesses) return null;
    s.accessCount += 1; return s.accessCount;
  }
  async insertGrant(g: GrantRecord) { this.chk(); this.grants.set(g.grantId, { ...g }); }
  async getGrant(id: string) { this.chk(); const g = this.grants.get(id); return g ? { ...g } : null; }
  async activateGrant(id: string, hash: string, expiresAt: number) {
    this.chk(); const g = this.grants.get(id);
    if (!g || g.status !== 'pending_verification') return false;
    g.status = 'active'; g.grantHash = hash; g.expiresAt = expiresAt; return true;
  }
  async recordVerifyAttempt(id: string) { this.chk(); const g = this.grants.get(id)!; g.verifyAttempts += 1; return g.verifyAttempts; }
}

export class MemoryAudit implements AuditSink {
  readonly events: ShareAuditEvent[] = []; fail = false;
  record(e: ShareAuditEvent) { if (this.fail) throw new Error('audit down'); this.events.push(e); }
  last(name?: string) { const l = name ? this.events.filter((e) => e.event === name) : this.events; return l[l.length - 1]; }
}

/** Allows exactly the (tenant, resource) pairs it was given. */
export class FakeAuthorizer implements ShareAuthorizer {
  readonly allowed = new Set<string>();
  allow(tenantId: string, resourceRef: string) { this.allowed.add(`${tenantId}|${resourceRef}`); }
  canShare(i: { actor: { tenantId: string }; resourceRef: string }) { return this.allowed.has(`${i.actor.tenantId}|${i.resourceRef}`); }
}

/** One-time-code verifier fake: the expected proof per challenge is fixed by the test. */
export class FakeVerifier implements RecipientVerifier {
  readonly started: { challengeId: string; recipientRef: string }[] = []; proof = '482913'; startFails = false; checkThrows = false;
  async start(i: { challengeId: string; recipientRef: string }) { if (this.startFails) throw new Error('channel down'); this.started.push({ challengeId: i.challengeId, recipientRef: i.recipientRef }); }
  async check(i: { proof: string }) { if (this.checkThrows) throw new Error('verifier down'); return i.proof === this.proof; }
}
