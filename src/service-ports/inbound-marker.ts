/**
 * P12-02-6: the Marketplace-owned inbound marker with a lease (design revision 5 section 3.2, F15). Stored in the existing idempotency store
 * (`KvState`), key `inbound-marker:<providerRef>`, no schema change: CLAIMED(expiresAt) or DONE(logId). The claim TTL is 120 s (above the
 * handler's p99 on the fixture, to be measured). A second delivery while CLAIMED and live answers IN_PROGRESS (503); after DONE it answers
 * DONE with the stored logId and the handler does not run; an expired CLAIMED (crash) is taken over once; release (owner down) is a first
 * delivery on retry. The Marketplace receiver calls this store; nothing here sends or writes MessageLog.
 */
export const INBOUND_MARKER_CLAIM_TTL_MS = 120_000;
export const INBOUND_MARKER_DONE_TTL_MS = 7 * 24 * 3600_000;
export const inboundMarkerKey = (providerRef: string): string => `inbound-marker:${providerRef}`;

export type InboundMarkerOutcome =
  | { state: 'CLAIMED' }
  | { state: 'IN_PROGRESS'; expiresAt: number }
  | { state: 'DONE'; logId: string };
export type InboundMarkerState = { state: 'CLAIMED'; expiresAt: number } | { state: 'DONE'; logId: string };

interface MarkerValue { state: 'CLAIMED' | 'DONE'; expiresAt: number; logId?: string }

export class KvInboundMarkerStore {
  constructor(private readonly prisma: { kvState: any }, private readonly now: () => number = Date.now) {}

  private interpret(value: unknown, now: number): InboundMarkerState | undefined {
    const v = value as MarkerValue | undefined;
    if (!v || typeof v !== 'object' || typeof v.expiresAt !== 'number' || v.expiresAt <= now) return undefined;
    if (v.state === 'DONE') return { state: 'DONE', logId: String(v.logId ?? '') };
    if (v.state === 'CLAIMED') return { state: 'CLAIMED', expiresAt: v.expiresAt };
    return undefined;
  }

  /** Claim the marker for one providerRef: CLAIMED for the winner, IN_PROGRESS while another holds a live lease, DONE after completion. */
  async claim(providerRef: string, ttlMs: number = INBOUND_MARKER_CLAIM_TTL_MS): Promise<InboundMarkerOutcome> {
    const key = inboundMarkerKey(providerRef);
    for (let attempt = 0; attempt < 3; attempt++) {
      const now = this.now();
      try {
        await this.prisma.kvState.create({ data: { key, value: { state: 'CLAIMED', expiresAt: now + ttlMs } } });
        return { state: 'CLAIMED' };
      } catch (e) {
        if ((e as { code?: string })?.code !== 'P2002') throw e;
      }
      const row = await this.prisma.kvState.findUnique({ where: { key } });
      if (!row) continue;
      const live = this.interpret(row.value, now);
      if (live?.state === 'DONE') return { state: 'DONE', logId: live.logId };
      if (live?.state === 'CLAIMED') return { state: 'IN_PROGRESS', expiresAt: live.expiresAt };
      // expired CLAIMED (crash) or expired DONE: take it over only when nobody else updated it in between (compare-and-set on updatedAt)
      const r = await this.prisma.kvState.updateMany({ where: { key, updatedAt: row.updatedAt }, data: { value: { state: 'CLAIMED', expiresAt: now + ttlMs } } });
      if (r?.count === 1) return { state: 'CLAIMED' };
    }
    const again = await this.read(providerRef);
    return again?.state === 'DONE' ? { state: 'DONE', logId: again.logId } : { state: 'IN_PROGRESS', expiresAt: again?.expiresAt ?? this.now() };
  }

  /** Complete the marker: duplicates answer DONE with this logId; the handler is not run again. */
  async done(providerRef: string, logId: string, ttlMs: number = INBOUND_MARKER_DONE_TTL_MS): Promise<void> {
    const key = inboundMarkerKey(providerRef);
    const value = { state: 'DONE', logId, expiresAt: this.now() + ttlMs } as unknown as never;
    await this.prisma.kvState.upsert({ where: { key }, create: { key, value }, update: { value } });
  }

  /** Release on owner-down so the retry is a first delivery. */
  async release(providerRef: string): Promise<void> {
    await this.prisma.kvState.deleteMany({ where: { key: inboundMarkerKey(providerRef) } });
  }

  /** Live state, or undefined when absent/expired. */
  async read(providerRef: string): Promise<InboundMarkerState | undefined> {
    const row = await this.prisma.kvState.findUnique({ where: { key: inboundMarkerKey(providerRef) } });
    if (!row) return undefined;
    return this.interpret(row.value, this.now());
  }
}
