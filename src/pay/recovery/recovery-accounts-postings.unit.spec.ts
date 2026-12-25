import { HOLD_EFFECT_DESTINATIONS } from '@kiorly/pay-contract/holds';
import { holdPostingKey, offsetPostingKey, recoveryPostingKey, reservePostingKey } from '@kiorly/pay-contract/recovery';
import { money } from '@kiorly/pay-contract';
import { A } from '../ledger';
import {
  assertFlows, assertLedgerAmount, assertSafeRef, EXISTING, FLOWS, isDebitNormal, LEDGER_COLUMN_MAX_MINOR, mustStayNonNegative, parseAccount, providerOf, RA, RecoveryLedgerError,
} from './recovery-accounts';
import {
  allocateFromBalanceTx, collectionReceiptTx, fundRefundTx, fundReserveTx, holdEffectTx, holdPlaceTx, offsetPayoutTx, payoutReturnTx, payoutSubmitTx, recoverFromReserveTx, releaseReserveTx, reverseTx, writeOffTx,
  type RecoveryTx,
} from './recovery-postings';

const code = (fn: () => unknown): string | undefined => { try { fn(); } catch (e) { return e instanceof RecoveryLedgerError ? e.code : `other:${String(e)}`; } return undefined; };
const sum = (t: RecoveryTx, side: 'debit' | 'credit') => t.postings.reduce((s, p) => s + p[side], 0);
const liab = (over: Record<string, number> = {}) => {
  const v = { customerRefund: 10000, commissionReversal: 1000, pspFeeLoss: 300, providerBase: 9000, platformBase: 0, providerAttributed: 9000, platformAttributed: 1300, ...over };
  const m = (n: number) => money(n, 'EGP');
  return { customerRefund: m(v.customerRefund), commissionReversal: m(v.commissionReversal), pspFeeLoss: m(v.pspFeeLoss), providerBase: m(v.providerBase), platformBase: m(v.platformBase), providerAttributed: m(v.providerAttributed), platformAttributed: m(v.platformAttributed) };
};

describe('account vocabulary', () => {
  it('names the new accounts per provider and refuses ids that could spell another account', () => {
    expect(RA.providerReceivable('p1')).toBe('PROVIDER_RECEIVABLE:p1');
    expect(RA.providerReserve('p1')).toBe('PROVIDER_RESERVE:p1');
    expect(RA.payoutHold('p1')).toBe('PAYOUT_HOLD:p1');
    expect(RA.payoutInTransit('p1')).toBe('PAYOUT_IN_TRANSIT:p1');
    expect(RA.legalDisposition('case-9')).toBe('LEGAL_DISPOSITION:case-9');
    for (const bad of ['', 'a:b', 'a b', 'a/b', '-x', 'x'.repeat(129), 'é']) expect(code(() => RA.payoutHold(bad))).toBe('INVALID_REF');
    expect(code(() => RA.payoutHold(undefined as unknown as string))).toBe('INVALID_REF');
    expect(() => assertSafeRef('cm1abcXYZ_09.-', 'x')).not.toThrow();
    expect(() => assertSafeRef('x'.repeat(128), 'x')).not.toThrow();
  });

  it('classifies normal sides like the existing ledger and the new accounts', () => {
    for (const a of [A.clearing, A.fees, A.promoFunded, A.sponsorFunded, A.corporateFunded, A.chargebackLoss, RA.providerReceivable('p'), 'PLATFORM_REFUND_ADVANCE', 'RECOVERY_WRITE_OFF']) expect(isDebitNormal(a)).toBe(true);
    for (const a of [A.payable('p'), A.held('p'), A.reviewHold('p'), A.refundPayable, A.marketplaceFees, A.patientRefundCredit, A.payoutInTransit, RA.providerReserve('p'), RA.payoutHold('p'), RA.payoutInTransit('p'), RA.legalDisposition('c')]) expect(isDebitNormal(a)).toBe(false);
    expect(EXISTING.payable('p')).toBe(A.payable('p'));
    expect(EXISTING.clearing).toBe(A.clearing); expect(EXISTING.fees).toBe(A.fees); expect(EXISTING.refundPayable).toBe(A.refundPayable); expect(EXISTING.marketplaceFees).toBe(A.marketplaceFees);
  });

  it('knows which accounts must stay non-negative and who owns an account', () => {
    for (const a of [RA.payable('p'), RA.providerReserve('p'), RA.payoutHold('p'), RA.payoutInTransit('p'), RA.providerReceivable('p'), RA.legalDisposition('c')]) expect(mustStayNonNegative(a)).toBe(true);
    for (const a of ['PSP_CLEARING', 'PSP_FEES', 'REFUND_PAYABLE', 'MARKETPLACE_FEES', 'PLATFORM_REFUND_ADVANCE', 'RECOVERY_WRITE_OFF', 'PAYOUT_IN_TRANSIT']) expect(mustStayNonNegative(a)).toBe(false);
    expect(parseAccount('PAYABLE:p1')).toEqual({ family: 'PAYABLE', ref: 'p1' });
    expect(parseAccount('PSP_CLEARING')).toEqual({ family: 'PSP_CLEARING', ref: null });
    expect(providerOf('PAYABLE:p1')).toBe('p1');
    expect(providerOf('PSP_CLEARING')).toBeNull();
    expect(providerOf('LEGAL_DISPOSITION:c1')).toBeNull();
  });

  it('refuses amounts the 32-bit ledger column cannot hold, and anything that is not a positive integer', () => {
    expect(code(() => assertLedgerAmount(LEDGER_COLUMN_MAX_MINOR + 1))).toBe('AMOUNT_TOO_LARGE');
    expect(() => assertLedgerAmount(LEDGER_COLUMN_MAX_MINOR)).not.toThrow();
    for (const bad of [0, -1, 1.5, NaN, Infinity, '5', null]) expect(code(() => assertLedgerAmount(bad))).toBe('INVALID_AMOUNT');
    expect(() => assertLedgerAmount(1)).not.toThrow();
  });
});

describe('flows of provider money (I10 as an allowlist)', () => {
  const line = (account: string, debit: number, credit: number) => ({ account, debit, credit });
  it('allows exactly the documented destinations', () => {
    expect(FLOWS['PAYOUT_HOLD']).toEqual(['PAYABLE', 'PROVIDER_RECEIVABLE', 'LEGAL_DISPOSITION']);
    for (const [from, to] of [['PAYABLE:p', 'PROVIDER_RECEIVABLE:p'], ['PAYABLE:p', 'PAYOUT_HOLD:p'], ['PAYABLE:p', 'PROVIDER_RESERVE:p'], ['PAYABLE:p', 'PAYOUT_IN_TRANSIT:p'], ['PAYOUT_HOLD:p', 'PAYABLE:p'],
      ['PAYOUT_HOLD:p', 'PROVIDER_RECEIVABLE:p'], ['PAYOUT_HOLD:p', 'LEGAL_DISPOSITION:c'], ['PROVIDER_RESERVE:p', 'PAYABLE:p'], ['PROVIDER_RESERVE:p', 'PROVIDER_RECEIVABLE:p'], ['PAYOUT_IN_TRANSIT:p', 'PAYABLE:p'], ['PAYOUT_IN_TRANSIT:p', 'PSP_CLEARING']] as const) {
      expect(code(() => assertFlows([line(from, 5, 0), line(to, 0, 5)]))).toBeUndefined();
    }
  });
  it('refuses every route to Kiorly revenue, clearing from a hold, or between holds and reserves the wrong way', () => {
    for (const [from, to] of [['PAYABLE:p', 'MARKETPLACE_FEES'], ['PAYOUT_HOLD:p', 'MARKETPLACE_FEES'], ['PROVIDER_RESERVE:p', 'MARKETPLACE_FEES'], ['PAYOUT_HOLD:p', 'PSP_CLEARING'], ['PAYOUT_HOLD:p', 'PSP_FEES'], ['PAYOUT_HOLD:p', 'REFUND_PAYABLE'],
      ['PAYABLE:p', 'PSP_CLEARING'], ['PROVIDER_RESERVE:p', 'PAYOUT_HOLD:p'], ['PROVIDER_RESERVE:p', 'LEGAL_DISPOSITION:c'], ['HELD:p', 'PAYABLE:p'], ['REVIEW_HOLD:p', 'PAYABLE:p'], ['PAYOUT_IN_TRANSIT:p', 'MARKETPLACE_FEES'],
      ['PAYABLE:p', 'RECOVERY_WRITE_OFF'], ['PAYABLE:p', 'PLATFORM_REFUND_ADVANCE'], ['PAYOUT_HOLD:p', 'PROVIDER_RESERVE:p']] as const) {
      expect(code(() => assertFlows([line(from, 5, 0), line(to, 0, 5)]))).toBe('FLOW_FORBIDDEN');
    }
  });
  it('a third leg cannot smuggle money to revenue, and one transaction names one provider', () => {
    expect(code(() => assertFlows([line('PAYOUT_HOLD:p', 10, 0), line('PAYABLE:p', 0, 6), line('MARKETPLACE_FEES', 0, 4)]))).toBe('FLOW_FORBIDDEN');
    expect(code(() => assertFlows([line('PAYABLE:p', 5, 0), line('PROVIDER_RECEIVABLE:q', 0, 5)]))).toBe('PROVIDER_MIXED');
  });
});

describe('builders', () => {
  it('use the U1 posting keys', () => {
    expect(allocateFromBalanceTx({ claimId: 'c1', providerId: 'p', currency: 'EGP', amount: 5, n: 3 }).key).toBe(recoveryPostingKey('c1', 'allocate', 3));
    expect(allocateFromBalanceTx({ claimId: 'c1', providerId: 'p', currency: 'EGP', amount: 5 }).key).toBe(recoveryPostingKey('c1', 'allocate', 1));
    expect(offsetPayoutTx({ payoutId: 'po1', claimId: 'c1', providerId: 'p', currency: 'EGP', amount: 5 }).key).toBe(offsetPostingKey('po1', 'c1'));
    expect(fundReserveTx({ ruleId: 'r1', paymentId: 'pay1', providerId: 'p', currency: 'EGP', amount: 5 }).key).toBe(reservePostingKey('r1', 'pay1'));
    expect(releaseReserveTx({ ruleId: 'r1', paymentId: 'pay1', providerId: 'p', currency: 'EGP', amount: 5 }).key).toBe(`${reservePostingKey('r1', 'pay1')}:release`);
    expect(recoverFromReserveTx({ claimId: 'c1', providerId: 'p', currency: 'EGP', amount: 5 }).key).toBe(recoveryPostingKey('c1', 'from-reserve', 1));
    expect(collectionReceiptTx({ claimId: 'c1', providerId: 'p', currency: 'EGP', amount: 5, receiptRef: 'bank-1' }).key).toBe(recoveryPostingKey('c1', 'receipt', 1));
    expect(writeOffTx({ claimId: 'c1', providerId: 'p', currency: 'EGP', amount: 5 }).key).toBe(recoveryPostingKey('c1', 'write-off', 1));
    expect(holdPlaceTx({ holdId: 'h1', providerId: 'p', currency: 'EGP', amount: 5 }).key).toBe(holdPostingKey('h1', 'place', 1));
    expect(holdEffectTx({ holdId: 'h1', providerId: 'p', currency: 'EGP', amount: 5, to: 'PAYABLE', n: 2 }).key).toBe(holdPostingKey('h1', 'release', 2));
    expect(holdEffectTx({ holdId: 'h1', providerId: 'p', currency: 'EGP', amount: 5, to: 'PROVIDER_RECEIVABLE' }).key).toBe(holdPostingKey('h1', 'convert', 1));
    expect(holdEffectTx({ holdId: 'h1', providerId: 'p', currency: 'EGP', amount: 5, to: 'LEGAL_DISPOSITION', caseRef: 'c9' }).key).toBe(holdPostingKey('h1', 'dispose', 1));
    expect(code(() => allocateFromBalanceTx({ claimId: 'c1', providerId: 'p', currency: 'EGP', amount: 5, n: 0 }))).toBe('INVALID_AMOUNT');
  });

  it('write the exact entries of the design', () => {
    expect(allocateFromBalanceTx({ claimId: 'c', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'PAYABLE:p', debit: 7, credit: 0 }, { account: 'PROVIDER_RECEIVABLE:p', debit: 0, credit: 7 }]);
    expect(offsetPayoutTx({ payoutId: 'po', claimId: 'c', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'PAYABLE:p', debit: 7, credit: 0 }, { account: 'PROVIDER_RECEIVABLE:p', debit: 0, credit: 7 }]);
    expect(recoverFromReserveTx({ claimId: 'c', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'PROVIDER_RESERVE:p', debit: 7, credit: 0 }, { account: 'PROVIDER_RECEIVABLE:p', debit: 0, credit: 7 }]);
    expect(fundReserveTx({ ruleId: 'r', paymentId: 'x', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'PAYABLE:p', debit: 7, credit: 0 }, { account: 'PROVIDER_RESERVE:p', debit: 0, credit: 7 }]);
    expect(releaseReserveTx({ ruleId: 'r', paymentId: 'x', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'PROVIDER_RESERVE:p', debit: 7, credit: 0 }, { account: 'PAYABLE:p', debit: 0, credit: 7 }]);
    const rc = collectionReceiptTx({ claimId: 'c', providerId: 'p', currency: 'EGP', amount: 7, receiptRef: 'bank-1' });
    expect(rc.postings).toEqual([{ account: 'PSP_CLEARING', debit: 7, credit: 0 }, { account: 'PROVIDER_RECEIVABLE:p', debit: 0, credit: 7 }]);
    expect(rc.memo).toBe('receipt:bank-1');
    expect(writeOffTx({ claimId: 'c', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'RECOVERY_WRITE_OFF', debit: 7, credit: 0 }, { account: 'PROVIDER_RECEIVABLE:p', debit: 0, credit: 7 }]);
    expect(holdPlaceTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'PAYABLE:p', debit: 7, credit: 0 }, { account: 'PAYOUT_HOLD:p', debit: 0, credit: 7 }]);
    expect(holdEffectTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 7, to: 'PAYABLE' }).postings).toEqual([{ account: 'PAYOUT_HOLD:p', debit: 7, credit: 0 }, { account: 'PAYABLE:p', debit: 0, credit: 7 }]);
    expect(holdEffectTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 7, to: 'PROVIDER_RECEIVABLE' }).postings).toEqual([{ account: 'PAYOUT_HOLD:p', debit: 7, credit: 0 }, { account: 'PROVIDER_RECEIVABLE:p', debit: 0, credit: 7 }]);
    const ld = holdEffectTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 7, to: 'LEGAL_DISPOSITION', caseRef: 'c9' });
    expect(ld.postings).toEqual([{ account: 'PAYOUT_HOLD:p', debit: 7, credit: 0 }, { account: 'LEGAL_DISPOSITION:c9', debit: 0, credit: 7 }]);
    expect(ld.memo).toBe('case:c9');
    expect(payoutSubmitTx({ key: 'k', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'PAYABLE:p', debit: 7, credit: 0 }, { account: 'PAYOUT_IN_TRANSIT:p', debit: 0, credit: 7 }]);
    expect(payoutReturnTx({ key: 'k', providerId: 'p', currency: 'EGP', amount: 7 }).postings).toEqual([{ account: 'PAYOUT_IN_TRANSIT:p', debit: 7, credit: 0 }, { account: 'PAYABLE:p', debit: 0, credit: 7 }]);
  });

  it('refuse a legal disposition without a case, a receipt without a reference, and unsafe ids', () => {
    expect(code(() => holdEffectTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 7, to: 'LEGAL_DISPOSITION' }))).toBe('INVALID_REF');
    expect(code(() => holdEffectTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 7, to: 'KIORLY' as never }))).toBe('FLOW_FORBIDDEN');
    expect(code(() => collectionReceiptTx({ claimId: 'c', providerId: 'p', currency: 'EGP', amount: 7, receiptRef: 'a b' }))).toBe('INVALID_REF');
    expect(code(() => holdPlaceTx({ holdId: 'h', providerId: 'p:q', currency: 'EGP', amount: 7 }))).toBe('INVALID_REF');
    expect(code(() => holdPlaceTx({ holdId: 'h', providerId: 'p', currency: 'egp', amount: 7 }))).toBe('INVALID_CURRENCY');
    expect(code(() => holdPlaceTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 0 }))).toBe('INVALID_AMOUNT');
  });

  it('fund the refund: provider base, commission reversal and platform base debited, the customer refund credited, balanced', () => {
    const t = fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'EGP', liability: liab(), paymentId: 'pay-1' });
    expect(t.postings).toEqual([
      { account: 'PROVIDER_RECEIVABLE:p', debit: 9000, credit: 0 }, { account: 'MARKETPLACE_FEES', debit: 1000, credit: 0 }, { account: 'REFUND_PAYABLE', debit: 0, credit: 10000 },
    ]);
    expect(t.paymentId).toBe('pay-1');
    expect(sum(t, 'debit')).toBe(sum(t, 'credit'));
  });

  it('fund the refund, shared liability with the provider carrying the PSP fee: the fee is credited to PSP_FEES', () => {
    const t = fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'EGP', liability: liab({ providerBase: 5400, platformBase: 3600, providerAttributed: 5700, platformAttributed: 4600 }) });
    expect(t.postings).toEqual([
      { account: 'PROVIDER_RECEIVABLE:p', debit: 5700, credit: 0 }, { account: 'PLATFORM_REFUND_ADVANCE', debit: 3600, credit: 0 }, { account: 'MARKETPLACE_FEES', debit: 1000, credit: 0 },
      { account: 'REFUND_PAYABLE', debit: 0, credit: 10000 }, { account: 'PSP_FEES', debit: 0, credit: 300 },
    ]);
    expect(sum(t, 'debit')).toBe(10300);
    expect(sum(t, 'credit')).toBe(10300);
  });

  it('fund the refund, platform only: no receivable leg', () => {
    const t = fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'EGP', liability: liab({ commissionReversal: 0, pspFeeLoss: 0, providerBase: 0, platformBase: 10000, providerAttributed: 0, platformAttributed: 10000 }) });
    expect(t.postings).toEqual([{ account: 'PLATFORM_REFUND_ADVANCE', debit: 10000, credit: 0 }, { account: 'REFUND_PAYABLE', debit: 0, credit: 10000 }]);
  });

  it('refuses a liability breakdown that does not add up or is in another currency', () => {
    expect(code(() => fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'EGP', liability: liab({ providerBase: 8000 }) }))).toBe('UNBALANCED');
    expect(code(() => fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'EGP', liability: liab({ providerAttributed: 9150, platformAttributed: 1150 }) }))).toBe('UNBALANCED'); // the fee is split over both sides: it is borne by exactly one
    expect(code(() => fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'EGP', liability: liab({ platformAttributed: 1000 }) }))).toBe('UNBALANCED'); // the fee is nowhere
    expect(code(() => fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'EGP', liability: liab({ providerAttributed: 9300 }) }))).toBe('UNBALANCED'); // the fee is on both sides
    expect(code(() => fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'EGP', liability: liab({ providerAttributed: 9300, platformAttributed: 1000 }) }))).toBeUndefined(); // the provider bears the whole fee
    expect(code(() => fundRefundTx({ claimId: 'c', providerId: 'p', currency: 'SAR', liability: liab() }))).toBe('CURRENCY_MIXED');
  });

  it('a reversal is the exact opposite under reversal:<key> and never touches the original', () => {
    const orig = holdPlaceTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 7 });
    const before = JSON.stringify(orig);
    const r = reverseTx({ key: orig.key, kind: orig.kind, providerId: 'p', currency: 'EGP', postings: orig.postings }, 'x'.repeat(600));
    expect(r.key).toBe(`reversal:${orig.key}`);
    expect(r.kind).toBe('REVERSAL:HOLD_PLACE');
    expect(r.postings).toEqual([{ account: 'PAYABLE:p', debit: 0, credit: 7 }, { account: 'PAYOUT_HOLD:p', debit: 7, credit: 0 }]);
    expect(r.memo).toHaveLength(500);
    expect(JSON.stringify(orig)).toBe(before);
  });

  it('A-10 static guard: no builder can reach revenue or a forfeit account, and the hold vocabulary is closed', () => {
    expect([...HOLD_EFFECT_DESTINATIONS]).toEqual(['PAYABLE', 'PROVIDER_RECEIVABLE', 'LEGAL_DISPOSITION']);
    const all: RecoveryTx[] = [
      allocateFromBalanceTx({ claimId: 'c', providerId: 'p', currency: 'EGP', amount: 1 }), offsetPayoutTx({ payoutId: 'o', claimId: 'c', providerId: 'p', currency: 'EGP', amount: 1 }),
      recoverFromReserveTx({ claimId: 'c', providerId: 'p', currency: 'EGP', amount: 1 }), fundReserveTx({ ruleId: 'r', paymentId: 'x', providerId: 'p', currency: 'EGP', amount: 1 }),
      releaseReserveTx({ ruleId: 'r', paymentId: 'x', providerId: 'p', currency: 'EGP', amount: 1 }), holdPlaceTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 1 }),
      holdEffectTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 1, to: 'PAYABLE' }), holdEffectTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 1, to: 'PROVIDER_RECEIVABLE' }),
      holdEffectTx({ holdId: 'h', providerId: 'p', currency: 'EGP', amount: 1, to: 'LEGAL_DISPOSITION', caseRef: 'c' }), payoutSubmitTx({ key: 'k', providerId: 'p', currency: 'EGP', amount: 1 }), payoutReturnTx({ key: 'k', providerId: 'p', currency: 'EGP', amount: 1 }),
    ];
    for (const t of all) {
      for (const p of t.postings) {
        expect(p.account).not.toMatch(/FORFEIT|REVENUE|MARKETPLACE_FEES|KIORLY/i);
        if (p.debit > 0 && /^(PAYABLE|PAYOUT_HOLD|PROVIDER_RESERVE)/.test(p.account)) expect(t.postings.filter((q) => q.credit > 0).every((q) => /^(PROVIDER_RECEIVABLE|PAYOUT_HOLD|PROVIDER_RESERVE|PAYOUT_IN_TRANSIT|PAYABLE|LEGAL_DISPOSITION)/.test(q.account))).toBe(true);
      }
      expect(sum(t, 'debit')).toBe(sum(t, 'credit'));
    }
  });
});
