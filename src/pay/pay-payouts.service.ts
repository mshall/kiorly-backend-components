import { createHash } from 'node:crypto';
import { Inject, Injectable, Optional } from '@nestjs/common';
import { COMMISSION_NETTING_PORT, type CommissionNettingPort } from '../common/commission-netting-port';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { OutboxService } from '../outbox/outbox-public';
import { PrismaService } from '../prisma/prisma.service';
import { payoutConfirmed, payoutReturned, payoutSubmitted } from './ledger';
import { postLedgerTx } from './pay-ledger';

/** Payout states (mandate section 22). SUBMITTED is never evidence of receipt; only CONFIRMED (a bank statement line or a provider confirmation) is. */
export const PAYOUT_TRANSITIONS: Record<string, readonly string[]> = {
  REQUESTED: ['APPROVED', 'FAILED'], APPROVED: ['SUBMITTED', 'FAILED'], SUBMITTED: ['PROCESSING', 'CONFIRMED', 'FAILED', 'RETURNED'], PROCESSING: ['CONFIRMED', 'FAILED', 'RETURNED'],
  CONFIRMED: ['RECONCILED', 'RETURNED'], FAILED: [], RETURNED: [], RECONCILED: [],
};

/** A payout rail port (G3). The only adapter here is PAYOUT_FILE: it writes a bank-agnostic CSV the finance team uploads to the bank. It moves no money by itself. */
export interface PayoutRail { name: 'PAYOUT_FILE' | 'BANK_API' | 'PROVIDER_DISBURSEMENT'; submit(batch: { batchRef: string; lines: Array<{ payoutRef: string; amountMinor: number; currency: string; beneficiaryRef: string }> }): Promise<{ batchRef: string; file?: { name: string; content: string; sha256: string } }> }
export const payoutFileRail: PayoutRail = {
  name: 'PAYOUT_FILE',
  async submit(b) {
    // Neutral layout (the bank's own layout is NEEDS_HUMAN LG-INT-PAY-14): beneficiary REFERENCE only, never an account number in Kiorly's database or logs; the bank resolves it.
    const rows = ['batch_ref,payout_ref,beneficiary_ref,currency,amount_minor', ...b.lines.map((l) => [b.batchRef, l.payoutRef, l.beneficiaryRef, l.currency, l.amountMinor].join(','))];
    const content = rows.join('\n') + '\n';
    return { batchRef: b.batchRef, file: { name: `${b.batchRef}.csv`, content, sha256: createHash('sha256').update(content).digest('hex') } };
  },
};

/**
 * WS2 payouts (G3, flag KX_PAY_PAYOUT_LIFECYCLE) and dispute intake (G8). Two people: the payout run is the requester (system), a finance user approves with a verified beneficiary
 * reference, a DIFFERENT finance user submits the batch. Ledger: submit moves PAYABLE -> PAYOUT_IN_TRANSIT, confirmation moves it out of clearing, a return puts it back to PAYABLE.
 * Real payouts stay blocked by the counsel route gate (COM-3) and by Gate D; nothing here contacts a bank.
 */
@Injectable()
export class PayPayoutService {
  constructor(private readonly prisma: PrismaService, private readonly outbox: OutboxService, @Optional() @Inject(COMMISSION_NETTING_PORT) private readonly netting?: CommissionNettingPort) {}

  private async move(id: string, from: string[], to: string, data: Record<string, unknown> = {}) {
    const r = await this.prisma.payout.updateMany({ where: { id, status: { in: from } }, data: { status: to, ...data } });
    if (!r.count) { const p = await this.prisma.payout.findUnique({ where: { id } }); if (!p) throw notFound('PAYOUT_NOT_FOUND', 'Unknown payout'); throw conflict('PAYOUT_TRANSITION', `Payout is ${p.status}; ${to} is not allowed from it`); }
    return this.prisma.payout.findUniqueOrThrow({ where: { id } });
  }

  async approve(id: string, actor: string, beneficiaryRef: string) {
    if (!/^ben_[A-Za-z0-9_-]{4,60}$/.test(beneficiaryRef ?? '')) throw badRequest('BENEFICIARY_REQUIRED', 'A verified beneficiary reference (ben_...) is required; account numbers never enter Kiorly');
    const p = await this.move(id, ['REQUESTED'], 'APPROVED', { approvedBy: actor, approvedAt: new Date(), beneficiaryRef });
    await this.prisma.auditLog.create({ data: { actor, action: 'pay.payout_approved', resource: 'Payout', resourceId: id, metadata: { amountMinor: p.amountMinor, currency: p.currency } } });
    return p;
  }

  /** Submit approved payouts as one batch on a rail. The submitter must not be the approver of any payout in it. Idempotent per payout (a payout joins one batch only). */
  async submitBatch(ids: string[], actor: string, rail: PayoutRail = payoutFileRail) {
    const list = await this.prisma.payout.findMany({ where: { id: { in: ids } } });
    if (list.length !== ids.length) throw notFound('PAYOUT_NOT_FOUND', 'Unknown payout in the batch');
    for (const p of list) { if (p.status !== 'APPROVED') throw conflict('PAYOUT_TRANSITION', `Payout ${p.id} is ${p.status}`); if (p.approvedBy === actor) throw forbidden('SAME_PERSON', 'The approver of a payout cannot also submit it'); }
    const batchRef = `pob_${newId('x').slice(2)}`;
    // File is pure (no money movement); build before the claim so a slow rail cannot leave a claimed row mid-flight.
    const out = await rail.submit({ batchRef, lines: list.map((p) => ({ payoutRef: p.payoutRef, amountMinor: p.amountMinor, currency: p.currency, beneficiaryRef: p.beneficiaryRef! })) });
    // Claim + SUBMITTED + ledger in one interactive tx (extended timeout: late CI suite load used to 500 on the default 5s).
    await this.prisma.$transaction(async (tx) => {
      const claimed = await tx.payout.updateMany({ where: { id: { in: ids }, status: 'APPROVED', railBatchRef: null }, data: { railBatchRef: batchRef, status: 'SUBMITTED', submittedAt: new Date(), rail: rail.name } });
      if (claimed.count !== ids.length) throw conflict('PAYOUT_RACE', 'A payout in the batch was submitted by someone else');
      for (const p of list) {
        if (p.amountMinor > 0) await postLedgerTx(tx, { key: `payout-submitted:${p.id}`, kind: 'PAYOUT_SUBMITTED', postings: payoutSubmitted(p.clinicId, p.amountMinor), clinicId: p.clinicId, currency: p.currency, memo: p.payoutRef });
      }
      await tx.auditLog.create({ data: { actor, action: 'pay.payout_batch_submitted', resource: 'Payout', resourceId: batchRef, metadata: { rail: rail.name, payouts: ids.length, sha256: out.file?.sha256 ?? null } } });
    }, { timeout: 30_000, maxWait: 30_000 });
    return { batchRef, file: out.file };
  }

  /** The bank (statement line) or the provider confirmed receipt. `evidenceRef` names the statement line or provider reference. */
  async confirm(id: string, actor: string, evidenceRef: string) {
    if (!evidenceRef || evidenceRef.length < 4) throw badRequest('EVIDENCE_REQUIRED', 'A confirmation needs the bank statement line or provider reference');
    const p = await this.move(id, ['SUBMITTED', 'PROCESSING'], 'CONFIRMED', { confirmedAt: new Date(), railRef: evidenceRef.slice(0, 120) });
    await this.prisma.$transaction(async (tx) => {
      if (p.amountMinor > 0) await postLedgerTx(tx, { key: `payout-confirmed:${p.id}`, kind: 'PAYOUT_CONFIRMED', postings: payoutConfirmed(p.amountMinor), clinicId: p.clinicId, currency: p.currency, memo: evidenceRef.slice(0, 120) });
      await this.outbox.enqueue(tx, { type: 'kiorly.payout_recorded', target: 'KIORLY', aggregateType: 'Payout', aggregateId: p.id, payload: { payoutId: p.id }, dedupeKey: `kiorly.payout_recorded:${p.id}` }); // the clinic is told only once money arrived
      await tx.auditLog.create({ data: { actor, action: 'pay.payout_confirmed', resource: 'Payout', resourceId: id, metadata: { evidenceRef: evidenceRef.slice(0, 120) } } });
    }, { timeout: 30_000, maxWait: 30_000 });
    return p;
  }

  /** The bank returned the money (wrong beneficiary, closed account): owed to the provider again; the deposits stay paid out to this payout until ops re-pays. */
  async returned(id: string, actor: string, code: string) {
    const p = await this.move(id, ['SUBMITTED', 'PROCESSING', 'CONFIRMED'], 'RETURNED', { failedAt: new Date(), failureCode: code.slice(0, 60) });
    await this.prisma.$transaction(async (tx) => {
      if (p.amountMinor > 0 && p.confirmedAt) await postLedgerTx(tx, { key: `payout-return-confirmed:${p.id}`, kind: 'PAYOUT_RETURN_FUNDS', postings: [{ account: 'PSP_CLEARING', debit: p.amountMinor, credit: 0 }, { account: 'PAYOUT_IN_TRANSIT', debit: 0, credit: p.amountMinor }], clinicId: p.clinicId, currency: p.currency });
      if (p.amountMinor > 0) await postLedgerTx(tx, { key: `payout-returned:${p.id}`, kind: 'PAYOUT_RETURNED', postings: payoutReturned(p.clinicId, p.amountMinor), clinicId: p.clinicId, currency: p.currency });
      await tx.auditLog.create({ data: { actor, action: 'pay.payout_returned', resource: 'Payout', resourceId: id, metadata: { code } } });
    }, { timeout: 30_000, maxWait: 30_000 });
    return p;
  }

  async fail(id: string, actor: string, code: string) {
    const before = await this.prisma.payout.findUnique({ where: { id } });
    const p = await this.move(id, ['REQUESTED', 'APPROVED', 'SUBMITTED', 'PROCESSING'], 'FAILED', { failedAt: new Date(), failureCode: code.slice(0, 60) });
    await this.prisma.$transaction(async (tx) => {
      if (before && ['SUBMITTED', 'PROCESSING'].includes(before.status) && p.amountMinor > 0) await postLedgerTx(tx, { key: `payout-failed:${p.id}`, kind: 'PAYOUT_FAILED', postings: payoutReturned(p.clinicId, p.amountMinor), clinicId: p.clinicId, currency: p.currency });
      // the deposits are free for the next payout run, and the commission netted from this payout is owed again (else the next run would deduct it twice)
      await tx.paymentIntent.updateMany({ where: { payoutId: id }, data: { payoutId: null } });
      if (p.commissionDeductedMinor > 0 && this.netting?.releaseForPayout) await this.netting.releaseForPayout(tx, { clinicId: p.clinicId, payoutId: p.id, payoutRef: p.payoutRef, reason: code });
      await tx.auditLog.create({ data: { actor, action: 'pay.payout_failed', resource: 'Payout', resourceId: id, metadata: { code } } });
    }, { timeout: 30_000, maxWait: 30_000 });
    return p;
  }

  async reconcile(id: string, actor: string) {
    const p = await this.move(id, ['CONFIRMED'], 'RECONCILED', { reconciledAt: new Date() });
    await this.prisma.auditLog.create({ data: { actor, action: 'pay.payout_reconciled', resource: 'Payout', resourceId: id, metadata: {} } });
    return p;
  }

  // ───────────── dispute intake (G8) ─────────────
  async submitDisputeEvidence(disputeId: string, actor: string, evidenceRef: string) {
    if (!evidenceRef || evidenceRef.length < 4) throw badRequest('EVIDENCE_REQUIRED', 'Name the evidence pack (document store reference); no clinical content goes to the provider');
    const r = await this.prisma.paymentDispute.updateMany({ where: { id: disputeId, state: 'OPEN', evidenceSubmittedAt: null }, data: { evidenceSubmittedAt: new Date() } });
    if (!r.count) throw conflict('DISPUTE_NOT_OPEN', 'Unknown, closed, or evidence already submitted');
    await this.prisma.auditLog.create({ data: { actor, action: 'pay.dispute_evidence_submitted', resource: 'PaymentDispute', resourceId: disputeId, metadata: { evidenceRef: evidenceRef.slice(0, 120) } } });
    return this.prisma.paymentDispute.findUniqueOrThrow({ where: { id: disputeId } });
  }
  async decideLiability(disputeId: string, actor: string, liability: 'PLATFORM' | 'MERCHANT' | 'PROVIDER') {
    const r = await this.prisma.paymentDispute.updateMany({ where: { id: disputeId }, data: { liability } });
    if (!r.count) throw notFound('DISPUTE_NOT_FOUND', 'Unknown dispute');
    await this.prisma.auditLog.create({ data: { actor, action: 'pay.dispute_liability', resource: 'PaymentDispute', resourceId: disputeId, metadata: { liability } } });
    return this.prisma.paymentDispute.findUniqueOrThrow({ where: { id: disputeId } });
  }
  /** Disputes whose evidence deadline is within `days` and still without evidence (an alert reads this). */
  disputesDueSoon(days = 3, now = new Date()) {
    return this.prisma.paymentDispute.findMany({ where: { state: 'OPEN', evidenceSubmittedAt: null, evidenceDueAt: { lte: new Date(now.getTime() + days * 86400_000) } }, orderBy: { evidenceDueAt: 'asc' }, take: 200 });
  }
}
