import { Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';

export type ActorKind = 'PERSON' | 'SYSTEM' | 'UNKNOWN';
export interface ActorName { id: string; displayName: string; kind: ActorKind }

/** Machine actors that write audit rows (sweeps, jobs, workers). Matched on the stored id; never resolved against the staff directory. */
export const isSystemActor = (id: string): boolean => !id.trim() || /^(system|cron|job|jobs|sweeper|scheduler|worker|bot|auto|automation)([:._-]|$)/i.test(id.trim());

/**
 * Read-only actor display names for audit screens. The stored audit rows keep the immutable principal id; the name is resolved at read time from the
 * internal staff directory (HR directory first, then the ops console contact). Only the display name leaves this service: no e-mail, phone or roles.
 * A system actor is labelled by the client ('System'); a principal that no longer exists falls back to its id.
 */
@Injectable()
export class ActorDirectoryService {
  constructor(private readonly prisma: PrismaService, private readonly zoneReads: ZoneReads) {}

  async resolve(ids: readonly string[]): Promise<Map<string, ActorName>> {
    const uniq = [...new Set(ids.map((i) => (i ?? '').trim()))].slice(0, 200);
    const out = new Map<string, ActorName>();
    const people = uniq.filter((i) => !isSystemActor(i));
    for (const id of uniq) if (isSystemActor(id)) out.set(id, { id, displayName: id, kind: 'SYSTEM' });
    if (people.length) {
      const [staff, contacts] = await Promise.all([
        this.prisma.internalStaffMember.findMany({ where: { passportSub: { in: people } }, select: { passportSub: true, displayName: true, status: true } }),
        this.zoneReads.of('OpsStaffContact').findMany({ where: { sub: { in: people } }, select: { sub: true, name: true } }),
      ]);
      for (const id of people) {
        const s = staff.filter((x) => x.passportSub === id).sort((a, b) => Number(b.status === 'ACTIVE') - Number(a.status === 'ACTIVE'))[0];
        const name = s?.displayName?.trim() || contacts.find((c) => c.sub === id)?.name?.trim();
        out.set(id, name ? { id, displayName: name, kind: 'PERSON' } : { id, displayName: id, kind: 'UNKNOWN' });
      }
    }
    return out;
  }
}
