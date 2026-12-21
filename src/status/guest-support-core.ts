import { randomBytes } from 'node:crypto';

/**
 * Guest support (a person locked out of their account has no sign-in to open a help case with). Pure rules.
 * Closed vocabularies only; no free text and no health information is ever collected here.
 */
export const GUEST_CATEGORIES = ['LOCKED_OUT', 'COMPLAINT', 'REFUND', 'OTHER'] as const;
export type GuestCategory = (typeof GUEST_CATEGORIES)[number];
export const TICKET_STATUSES = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'] as const;
export type TicketStatus = (typeof TICKET_STATUSES)[number];
export const COMPLAINT_STATUSES = ['NONE', 'RECEIVED', 'UNDER_REVIEW', 'RESOLVED'] as const;
export const REFUND_STATUSES = ['NONE', 'REQUESTED', 'APPROVED', 'PAID', 'DECLINED'] as const;
/** The accountable queue and the ladder; role names, not people. */
export const ESCALATION_LADDER = ['support_agent', 'support_lead', 'operations_lead'] as const;

const ALPHABET = 'ABCDEFGHJKMNPQRSTVWXYZ23456789'; // no 0/O/1/I/L: read aloud over the phone
export function newTicketRef(rnd: (n: number) => Buffer = randomBytes): string {
  const b = rnd(8);
  let s = '';
  for (let i = 0; i < 8; i++) s += ALPHABET[b[i]! % ALPHABET.length];
  return `KS-${s.slice(0, 4)}-${s.slice(4)}`;
}
export const isTicketRef = (v: unknown): v is string => typeof v === 'string' && /^KS-[A-Z2-9]{4}-[A-Z2-9]{4}$/.test(v.trim().toUpperCase());
export const normalizeRef = (v: string) => v.trim().toUpperCase();

export interface SupportPolicyRow { market: string; hoursAr: string | null; hoursEn: string | null; firstResponseHours: number | null; complaintDays: number | null; refundDays: number | null; approvedBy: string | null; approvedAt: Date | null }

/** What the public may be told: approved values only. Anything unapproved is null and the page says "not announced yet". */
export function publicSupportPolicy(p: SupportPolicyRow | null) {
  const ok = !!p && !!p.approvedBy && !!p.approvedAt;
  return {
    approved: ok,
    hoursAr: ok ? p!.hoursAr : null, hoursEn: ok ? p!.hoursEn : null,
    firstResponseHours: ok ? p!.firstResponseHours : null,
    complaintDays: ok ? p!.complaintDays : null,
    refundDays: ok ? p!.refundDays : null,
    ownerRole: ESCALATION_LADDER[0], escalation: [...ESCALATION_LADDER],
  };
}

/** Escalation is due when the first-response promise is approved and exceeded without a first response. Unapproved policy means never "overdue". */
export function escalationDue(t: { status: string; createdAt: Date; firstResponseAt: Date | null; escalationLevel: number }, p: SupportPolicyRow | null, now: Date): boolean {
  if (!p || !p.approvedBy || p.firstResponseHours == null) return false;
  if (t.firstResponseAt || t.status === 'RESOLVED' || t.status === 'CLOSED') return false;
  if (t.escalationLevel >= ESCALATION_LADDER.length - 1) return false;
  return now.getTime() - t.createdAt.getTime() > p.firstResponseHours * 3_600_000;
}

/** The answer to "where is my request": no contact details, no internal notes. */
export function publicTicketView(t: { ref: string; category: string; status: string; ownerRole: string; escalationLevel: number; complaintStatus: string; refundStatus: string; createdAt: Date; resolvedAt: Date | null }, p: SupportPolicyRow | null) {
  const pol = publicSupportPolicy(p);
  return {
    ref: t.ref, category: t.category, status: t.status, owner: t.ownerRole, escalationLevel: t.escalationLevel,
    complaintStatus: t.category === 'COMPLAINT' || t.complaintStatus !== 'NONE' ? t.complaintStatus : null,
    refundStatus: t.category === 'REFUND' || t.refundStatus !== 'NONE' ? t.refundStatus : null,
    refundTimelineDays: pol.refundDays, firstResponseHours: pol.firstResponseHours,
    createdAt: t.createdAt.toISOString(), resolvedAt: t.resolvedAt ? t.resolvedAt.toISOString() : null,
  };
}

const ALLOWED: Record<string, string[]> = { OPEN: ['IN_PROGRESS', 'RESOLVED', 'CLOSED'], IN_PROGRESS: ['RESOLVED', 'CLOSED', 'OPEN'], RESOLVED: ['CLOSED', 'OPEN'], CLOSED: [] };
export const canMove = (from: string, to: string) => from === to || (ALLOWED[from] ?? []).includes(to);
