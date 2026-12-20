import { canMove, escalationDue, isTicketRef, newTicketRef, publicSupportPolicy, publicTicketView, type SupportPolicyRow } from './guest-support-core';

const approved: SupportPolicyRow = { market: 'EG', hoursAr: 'من السبت إلى الخميس', hoursEn: 'Sat to Thu', firstResponseHours: 24, complaintDays: 7, refundDays: 14, approvedBy: 'adm_b', approvedAt: new Date('2026-12-01') };
const draft: SupportPolicyRow = { ...approved, approvedBy: null, approvedAt: null };
const now = new Date('2026-12-12T12:00:00Z');

describe('guest support rules (T20)', () => {
  it('references are readable, unique-looking and validated', () => {
    const r = newTicketRef();
    expect(isTicketRef(r)).toBe(true);
    expect(isTicketRef(r.toLowerCase())).toBe(true);
    expect(isTicketRef('KS-0000-0000')).toBe(false);
    expect(newTicketRef()).not.toBe(r);
  });
  it('an unapproved policy publishes nothing but the structure', () => {
    expect(publicSupportPolicy(null)).toMatchObject({ approved: false, hoursAr: null, firstResponseHours: null, refundDays: null, ownerRole: 'support_agent' });
    expect(publicSupportPolicy(draft)).toMatchObject({ approved: false, hoursEn: null, complaintDays: null });
    expect(publicSupportPolicy(approved)).toMatchObject({ approved: true, firstResponseHours: 24, refundDays: 14, hoursEn: 'Sat to Thu' });
  });
  it('the public ticket view carries no contact and gives a timeline only when approved', () => {
    const t = { ref: 'KS-ABCD-EFGH', category: 'REFUND', status: 'OPEN', ownerRole: 'support_agent', escalationLevel: 0, complaintStatus: 'NONE', refundStatus: 'REQUESTED', createdAt: now, resolvedAt: null };
    expect(publicTicketView(t, draft)).toMatchObject({ refundStatus: 'REQUESTED', refundTimelineDays: null, complaintStatus: null });
    expect(publicTicketView(t, approved).refundTimelineDays).toBe(14);
    expect(JSON.stringify(publicTicketView(t, approved))).not.toMatch(/contact|hash/i);
  });
  it('escalation is due only past an approved first-response promise, and stops at the top of the ladder', () => {
    const t = { status: 'OPEN', createdAt: new Date(now.getTime() - 25 * 3_600_000), firstResponseAt: null, escalationLevel: 0 };
    expect(escalationDue(t, approved, now)).toBe(true);
    expect(escalationDue(t, draft, now)).toBe(false);
    expect(escalationDue(t, null, now)).toBe(false);
    expect(escalationDue({ ...t, firstResponseAt: now }, approved, now)).toBe(false);
    expect(escalationDue({ ...t, escalationLevel: 2 }, approved, now)).toBe(false);
    expect(escalationDue({ ...t, createdAt: new Date(now.getTime() - 3_600_000) }, approved, now)).toBe(false);
  });
  it('status moves are constrained', () => {
    expect(canMove('OPEN', 'IN_PROGRESS')).toBe(true);
    expect(canMove('CLOSED', 'OPEN')).toBe(false);
    expect(canMove('RESOLVED', 'OPEN')).toBe(true);
  });
});
