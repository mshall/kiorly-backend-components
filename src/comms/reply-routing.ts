import { addressHash } from '../common/privacy-hash';

/**
 * P12-02-6: the read-only decision split out of `CommsService.routeReply` (design revision 5, section 3.2 item 5).
 * It answers only "would the product reply router claim this inbound message?" — no outbox write, no audit, no send.
 * Both `CommsService.routeReply` and the HELD inbound-relay sweep/handler use this function, so the decision and the act can never drift apart.
 */
export type ReplyRouteReason = 'NOT_APPLICABLE' | 'NO_COMMUNICATION' | 'NO_CALLBACK_URL' | 'NO_REPLY_ENDPOINT';

export interface ReplyRouteClaim {
  claim: true;
  communication: { id: string; product: string; orgId: string; recipientRef: string };
  callbackUrl: string;
}
export interface ReplyRouteNoClaim {
  claim: false;
  reason: ReplyRouteReason;
  communicationId?: string;
  product?: string;
}
export type ReplyRouteDecision = ReplyRouteClaim | ReplyRouteNoClaim;

export async function wouldRoute(prisma: any, m: { channel: string; from: string }, opts: { now?: number } = {}): Promise<ReplyRouteDecision> {
  if (m.channel !== 'WHATSAPP' && m.channel !== 'SMS') return { claim: false, reason: 'NOT_APPLICABLE' };
  const now = opts.now ?? Date.now();
  const since = new Date(now - 24 * 3600_000);
  // The latest product communication to that address within the 24 h session window, with a non-failed attempt on this channel.
  const c = await prisma.communication.findFirst({
    where: {
      contactHashes: { has: addressHash(m.from) },
      product: { not: 'kiorly' },
      dryRun: false,
      attempts: { some: { channel: m.channel, status: { not: 'FAILED' }, at: { gte: since } } },
    },
    orderBy: { createdAt: 'desc' },
  });
  if (!c) return { claim: false, reason: 'NO_COMMUNICATION' };
  const conf = await prisma.commsProductConfig.findUnique({ where: { product: c.product } });
  if (!conf?.callbackUrl) return { claim: false, reason: 'NO_CALLBACK_URL', communicationId: c.id, product: c.product };
  // The relay gate is callbackUrl only, never replyRouting: replyRouting means the product serves {callbackUrl}/replies (routeReply only).
  if (!conf.replyRouting) return { claim: false, reason: 'NO_REPLY_ENDPOINT', communicationId: c.id, product: c.product };
  return { claim: true, communication: { id: c.id, product: c.product, orgId: c.orgId, recipientRef: c.recipientRef }, callbackUrl: conf.callbackUrl };
}
