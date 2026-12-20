import type { PrismaService } from '../prisma/prisma.service';
import { badRequest, notFound } from '../common/errors';
import { canonicalFlagKey } from './flag-catalogue';

/** Single source of the approval-ticket vocabulary (the Control Center mirrors these lists; keep them in step). */
export const APPROVAL_KINDS = ['LAUNCH_GATE', 'FLAG_CHANGE', 'OTHER'] as const;
export const APPROVAL_JUSTIFICATIONS = ['COUNSEL_MEMO', 'CLINICAL_SAFETY_REVIEW', 'SECURITY_REVIEW', 'FOUNDER_DECISION', 'PILOT_READINESS', 'OTHER'] as const;
export const APPROVAL_SCOPES = ['GLOBAL', 'MARKET', 'ORG', 'COHORT'] as const;

export type ApprovalEffectiveStatus = 'APPROVED' | 'REVOKED' | 'EXPIRED';
export const effectiveStatus = (r: { status: string; expiresAt: Date | null }, now = new Date()): ApprovalEffectiveStatus =>
  r.status === 'REVOKED' ? 'REVOKED' : r.expiresAt && r.expiresAt.getTime() <= now.getTime() ? 'EXPIRED' : 'APPROVED';

/**
 * Validates an approval ticket for recording launch-gate evidence on one flag. Rejects unknown, REVOKED and EXPIRED tickets, tickets of another kind,
 * of another flag, or for a scope the flag does not support. The ticket's approver and date are authoritative (the caller must use the returned values).
 */
export async function verifyGateTicket(prisma: Pick<PrismaService, 'approvalRecord'>, ticketId: string, flag: { key: string; scopes: string[] }, now = new Date()) {
  const t = await prisma.approvalRecord.findFirst({ where: { OR: [{ id: ticketId }, { ticketNo: ticketId }] } });
  if (!t) throw notFound('APPROVAL_TICKET_NOT_FOUND', 'No such approval ticket');
  const st = effectiveStatus(t, now);
  if (st === 'REVOKED') throw badRequest('APPROVAL_TICKET_REVOKED', `Approval ticket ${t.ticketNo} was revoked`);
  if (st === 'EXPIRED') throw badRequest('APPROVAL_TICKET_EXPIRED', `Approval ticket ${t.ticketNo} has expired`);
  if (t.kind !== 'LAUNCH_GATE') throw badRequest('APPROVAL_TICKET_MISMATCH', `Approval ticket ${t.ticketNo} is not a launch-gate approval`);
  if (canonicalFlagKey(t.subjectKey) !== flag.key) throw badRequest('APPROVAL_TICKET_MISMATCH', `Approval ticket ${t.ticketNo} was issued for ${t.subjectKey}, not ${flag.key}`);
  if (!flag.scopes.includes(t.scope)) throw badRequest('APPROVAL_TICKET_MISMATCH', `Approval ticket ${t.ticketNo} has scope ${t.scope}, which ${flag.key} does not support`);
  return { id: t.id, ticketNo: t.ticketNo, approverName: t.approverName, approvedOn: t.approvedOn };
}
