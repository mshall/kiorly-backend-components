/**
 * P12-02-6: `wouldRoute` is the read-only reply-routing decision split out of `CommsService.routeReply` (design revision 5, section 3.2 item 5).
 * Red-first: `./reply-routing` does not exist on the base. Synthetic data only; no real phone, message or product.
 */
import { decryptField } from '../common/crypto';
import { addressHash } from '../common/privacy-hash';
import { wouldRoute } from './reply-routing';
import { CommsService } from './comms.service';

const NOW = Date.now();
const PHONE = '+201000000001';
const HASH = addressHash(PHONE);
const comm = (over: Record<string, unknown> = {}) => ({
  id: 'kx_cm_reply_1', product: 'marketplace', orgId: 'org_1', recipientRef: 'pat_1', dryRun: false,
  contactHashes: [HASH], attempts: [{ channel: 'WHATSAPP', status: 'SENT', at: new Date(NOW - 3600_000) }], ...over,
});

/** Small fake Prisma that applies the exact where-clause `wouldRoute` sends, so the fixture matrix can exercise the filter. */
function mkPrisma(communications: any[] = [], configs: Record<string, any> = {}) {
  const audits: any[] = [];
  const prisma: any = {
    communication: {
      findFirst: jest.fn(async ({ where }: any) => communications.find((c) => {
        if (where.contactHashes?.has && !c.contactHashes?.includes(where.contactHashes.has)) return false;
        if (where.product?.not !== undefined && c.product === where.product.not) return false;
        if (where.dryRun !== undefined && c.dryRun !== where.dryRun) return false;
        const some = where.attempts?.some;
        if (some && !(c.attempts ?? []).some((a: any) => (some.channel === undefined || a.channel === some.channel) && (some.status?.not === undefined || a.status !== some.status.not) && (!some.at?.gte || a.at >= some.at.gte))) return false;
        return true;
      }) ?? null),
    },
    commsProductConfig: { findUnique: jest.fn(async ({ where }: any) => configs[where.product] ?? null) },
    auditLog: { create: jest.fn(async (args: any) => { audits.push(args.data); return args.data; }) },
  };
  return { prisma, audits };
}
const enqueue = () => jest.fn(async () => ({ id: 'ob_1' }));
const svc = (prisma: any, outbox: any) => new CommsService(prisma, {} as any, {} as any, outbox, {} as any, {} as any);
const msg = (over: Record<string, unknown> = {}) => ({ channel: 'WHATSAPP', from: PHONE, text: 'booking question', providerRef: 'wamid.REPLY.FIXTURE.1', ...over }) as any;

describe('wouldRoute: pure read decision, matrix parity with routeReply', () => {
  it('a recent non-failed product communication + callbackUrl + replyRouting claims the reply (and does no write by itself)', async () => {
    const c = comm({ product: 'pharmacy' });
    const { prisma, audits } = mkPrisma([c], { pharmacy: { callbackUrl: 'https://product.example/api/comms/callback', replyRouting: true } });
    const d = await wouldRoute(prisma, msg(), { now: NOW });
    expect(d).toEqual({ claim: true, communication: { id: c.id, product: 'pharmacy', orgId: 'org_1', recipientRef: 'pat_1' }, callbackUrl: 'https://product.example/api/comms/callback' });
    expect(prisma.communication.findFirst).toHaveBeenCalledTimes(1);
    expect(audits).toHaveLength(0);
  });

  it.each([
    ['channel not WHATSAPP/SMS', { channel: 'EMAIL' as const }, [comm()], {}, 'NOT_APPLICABLE', 0],
    ['no communication for the address', {}, [], {}, 'NO_COMMUNICATION', 0],
    ['only a FAILED attempt', {}, [comm({ attempts: [{ channel: 'WHATSAPP', status: 'FAILED', at: new Date(NOW - 3600_000) }] })], {}, 'NO_COMMUNICATION', 0],
    ['attempt older than 24 h', {}, [comm({ attempts: [{ channel: 'WHATSAPP', status: 'SENT', at: new Date(NOW - 25 * 3600_000) }] })], {}, 'NO_COMMUNICATION', 0],
    ['dryRun communication', {}, [comm({ dryRun: true })], {}, 'NO_COMMUNICATION', 0],
    ['communication of kiorly itself', {}, [comm({ product: 'kiorly' })], {}, 'NO_COMMUNICATION', 0],
    ['other channel attempt only', {}, [comm({ attempts: [{ channel: 'SMS', status: 'SENT', at: new Date(NOW - 3600_000) }] })], {}, 'NO_COMMUNICATION', 0],
    ['callbackUrl missing', {}, [comm()], { marketplace: { replyRouting: true } }, 'NO_CALLBACK_URL', 0],
    ['replyRouting off', {}, [comm()], { marketplace: { callbackUrl: 'https://product.example/cb', replyRouting: false } }, 'NO_REPLY_ENDPOINT', 1],
    ['replyRouting absent', {}, [comm()], { marketplace: { callbackUrl: 'https://product.example/cb' } }, 'NO_REPLY_ENDPOINT', 1],
  ])('%s → %s; routeReply agrees and audits only the named no-endpoint case', async (_name, mOver, comms, configs, reason, auditCount) => {
    const { prisma, audits } = mkPrisma(comms, configs);
    const m = msg(mOver);
    const d = await wouldRoute(prisma, m, { now: NOW });
    expect(d.claim).toBe(false);
    if (!d.claim) expect(d.reason).toBe(reason);
    const outbox = { enqueue: enqueue() };
    const s = svc(prisma, outbox);
    await expect(s.routeReply(m)).resolves.toBe(false);
    expect(outbox.enqueue).not.toHaveBeenCalled();
    expect(audits).toHaveLength(auditCount);
    if (auditCount) expect(audits[0]).toMatchObject({ action: 'comms.reply_not_forwarded_no_reply_endpoint', resourceId: 'kx_cm_reply_1' });
  });

  it('claim: routeReply enqueues exactly one encrypted CommunicationReply and audits reply_routed, equal to the old decision', async () => {
    const c = comm({ product: 'pharmacy' });
    const { prisma, audits } = mkPrisma([c], { pharmacy: { callbackUrl: 'https://product.example/api/comms/callback', replyRouting: true } });
    const m = msg({ text: 'synthetic reply text' });
    const d = await wouldRoute(prisma, m, { now: NOW });
    expect(d.claim).toBe(true);
    const outbox = { enqueue: enqueue() };
    await expect(svc(prisma, outbox).routeReply(m)).resolves.toBe(true);
    expect(outbox.enqueue).toHaveBeenCalledTimes(1);
    const arg = (outbox.enqueue as jest.Mock).mock.calls[0][1];
    expect(arg).toMatchObject({ type: 'comms.status_callback', aggregateType: 'Communication', aggregateId: c.id, target: 'PRODUCT:pharmacy', dedupeKey: 'reply:kx_cm_reply_1:wamid.REPLY.FIXTURE.1' });
    expect(arg.payload.type).toBe('CommunicationReply');
    expect(typeof arg.payload.dataEnc).toBe('string');
    expect(decryptField(arg.payload.dataEnc)).toContain('synthetic reply text');
    expect(JSON.stringify(arg)).not.toContain(PHONE); // contact data travels encrypted only
    expect(audits).toHaveLength(1);
    expect(audits[0]).toMatchObject({ action: 'comms.reply_routed', resourceId: c.id });
  });
});
