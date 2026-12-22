import { Injectable } from '@nestjs/common';
import { ModuleRef } from '@nestjs/core';
import { PayService } from './pay.service';

/** The provider's side of SVC.payRefundCredit: the signed port command lands on the owner's own PayService (resolved lazily, so PayService can itself inject the token without a cycle). */
@Injectable()
export class PayRefundCreditHandle {
  constructor(private readonly moduleRef: ModuleRef) {}
  refundCreditExpired(payload: { lotId: string; amountMinor: number; refundId?: string }) { return this.moduleRef.get(PayService, { strict: false }).refundCreditExpired(payload); }
}
