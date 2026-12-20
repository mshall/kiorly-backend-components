import { Injectable, Inject } from '@nestjs/common';
import { badRequest, conflict, forbidden, notFound } from '../common/errors';
import { newId } from '../common/ids';
import { FlagsService } from '../control-plane/control-plane-public';
import { PrismaService } from '../prisma/prisma.service';
import { ZoneReads } from '../prisma/zone-reads';
import { MARKETPLACE_OWNED_ACCESS, type MarketplaceOwnedAccess } from '../common/ports/owner-reads.port';
import {
  authorize, buildOverview, PERMISSIONS, resolvePeople, stampOf, validateInvite, validateOverlay,
  type AuthorityFacts, type FamilyPermission, type PersonAccess, type RawFamilyItem,
} from './family-hub-core';

export const FAMILY_HUB_FLAG = 'kiorly.family_hub';
const MARKET = 'EG';
const D = 86_400_000;
const UNAVAILABLE = () => notFound('PERSON_NOT_AVAILABLE', 'This person is not available to you');

export interface QueuedAction { id: string; person: string; permission: string; stamp?: string }

@Injectable()
export class FamilyHubService {
  constructor(private readonly prisma: PrismaService, @Inject(MARKETPLACE_OWNED_ACCESS) private readonly marketplaceAccess: MarketplaceOwnedAccess, private readonly flags: FlagsService, private readonly zoneReads: ZoneReads) {}

  on() { return this.flags.assertEnabled(FAMILY_HUB_FLAG, { market: MARKET }); }

  private async audit(actorSub: string, p: { ownerSub: string; person: string; role: string; action: string; outcome: 'ALLOWED' | 'DENIED'; code?: string; grantId?: string | null }) {
    await this.marketplaceAccess.recordAccessEvent().create({ data: { id: newId('kx_ra'), ownerSub: p.ownerSub, person: p.person, actorSub, actorRole: p.role, action: p.action, outcome: p.outcome, code: p.code ?? null, grantId: p.grantId ?? null } });
  }

  /** Rows read afresh on EVERY call: there is no cache of a decision anywhere on the server. */
  async facts(actorSub: string): Promise<AuthorityFacts> {
    const [held, grants] = await Promise.all([
      this.prisma.familyAuthority.findMany({ where: { holderSub: actorSub, status: { in: ['ACTIVE', 'PENDING'] } } }),
      this.prisma.careFamilyGrant.findMany({ where: { memberSub: actorSub } }),
    ]);
    const overlays = grants.length ? await this.prisma.familyAuthority.findMany({ where: { kind: 'DELEGATE_OVERLAY', grantId: { in: grants.map((g) => g.id) } } }) : [];
    const depIds = held.map((a) => a.dependantId).filter((x): x is string => !!x);
    const dependants = await this.prisma.dependant.findMany({ where: { OR: [{ guardianSub: actorSub }, ...(depIds.length ? [{ id: { in: depIds } }] : [])] } });
    const rows = new Map([...held, ...overlays].map((a) => [a.id, a]));
    return {
      actorSub,
      dependants: dependants.map((d) => ({ id: d.id, guardianSub: d.guardianSub, nameEn: d.nameEn, nameAr: d.nameAr, dateOfBirth: d.dateOfBirth, evidence: d.evidence, expiresAt: d.expiresAt, deletedAt: d.deletedAt })),
      grants: grants.map((g) => ({ id: g.id, ownerSub: g.ownerSub, memberSub: g.memberSub, scope: g.scope, scopes: g.scopes, status: g.status, expiresAt: g.expiresAt, revokedAt: g.revokedAt })),
      authorities: [...rows.values()].map((a) => ({ id: a.id, kind: a.kind, dependantId: a.dependantId, grantId: a.grantId, ownerSub: a.ownerSub, holderSub: a.holderSub, permissions: a.permissions, status: a.status, verifiedAt: a.verifiedAt, expiresAt: a.expiresAt, revokedAt: a.revokedAt, version: a.version })),
    };
  }

  async people(actorSub: string, now = new Date()): Promise<{ people: PersonAccess[]; facts: AuthorityFacts }> {
    const facts = await this.facts(actorSub);
    return { people: resolvePeople(facts, now), facts };
  }

  private async labels(people: readonly PersonAccess[], facts: AuthorityFacts): Promise<Record<string, { name: string; nameAr: string | null }>> {
    const out: Record<string, { name: string; nameAr: string | null }> = {};
    const owners = [...new Set(people.filter((p) => !p.dependantId && p.relation !== 'SELF').map((p) => p.ownerSub))];
    const profiles = owners.length ? await this.prisma.patientProfile.findMany({ where: { sub: { in: owners } }, select: { sub: true, nameEn: true } }) : [];
    for (const p of people) {
      if (p.relation === 'SELF') out[p.key] = { name: '', nameAr: null };
      else if (p.dependantId) { const d = facts.dependants.find((x) => x.id === p.dependantId); out[p.key] = { name: d?.nameEn ?? '', nameAr: d?.nameAr ?? null }; }
      else out[p.key] = { name: profiles.find((x) => x.sub === p.ownerSub)?.nameEn ?? '', nameAr: null };
    }
    return out;
  }

  /** What Kiorly holds about ONE reachable person, reduced later to what the actor's authority allows (a payer: payments only). */
  private async gather(p: PersonAccess, now: Date): Promise<RawFamilyItem[]> {
    const db = this.prisma;
    const out: RawFamilyItem[] = [];
    const own = !p.dependantId; // reminders and insurance carry no dependant: they belong to the account holder
    const bookings = await this.zoneReads.of('BookingIntent').findMany({ where: { sub: p.ownerSub, dependantId: p.dependantId, status: { notIn: ['INTENT'] } }, orderBy: { startsAt: 'desc' }, take: 200 });
    if (p.relation !== 'PAYER') {
      for (const b of bookings) out.push({ id: b.id, kind: 'APPOINTMENT', personKey: p.key, at: b.startsAt, endsAt: b.endsAt, status: b.status, facilityRef: b.clinicId });
      for (const r of await this.zoneReads.of('SharedRecord').findMany({ where: { sub: p.ownerSub, dependantId: p.dependantId, status: 'ACTIVE' }, orderBy: { createdAt: 'desc' }, take: 30 }))
        out.push({ id: r.id, kind: 'DOCUMENT', personKey: p.key, at: r.signedAt ?? r.createdAt, status: r.kind, title: r.title, facilityRef: r.clinicId });
      if (own) {
        for (const f of await this.zoneReads.of('FollowUpReminder').findMany({ where: { sub: p.ownerSub, status: 'SCHEDULED', dueAt: { gte: now } }, orderBy: { dueAt: 'asc' }, take: 30 }))
          out.push({ id: f.id, kind: 'REMINDER', personKey: p.key, at: f.dueAt, status: f.status, facilityRef: f.clinicId });
        for (const m of await this.zoneReads.of('PatientInsuranceMembership').findMany({ where: { sub: p.ownerSub, active: true, validUntil: { not: null, lte: new Date(now.getTime() + 60 * D), gte: new Date(now.getTime() - 30 * D) } }, take: 10 }))
          out.push({ id: m.id, kind: 'INSURANCE_EXPIRY', personKey: p.key, at: m.validUntil!, status: m.validUntil! < now ? 'EXPIRED' : 'EXPIRING', title: m.insurerName });
      }
    }
    for (const b of bookings.filter((x) => x.depositStatus === 'REQUIRED' && x.status === 'HELD' && (!x.holdExpiresAt || x.holdExpiresAt > now)))
      out.push({ id: `due_${b.id}`, kind: 'PAYMENT', personKey: p.key, at: b.holdExpiresAt ?? b.startsAt, status: 'HELD', amountMinor: b.depositAmountMinor, currency: b.currency });
    const ids = bookings.map((b) => b.id);
    const or = [...(ids.length ? [{ bookingId: { in: ids } }] : []), ...(own ? [{ sub: p.ownerSub, bookingId: null }] : [])];
    const pays = or.length ? await db.paymentIntent.findMany({ where: { OR: or, status: { in: ['CAPTURED', 'REFUNDED', 'PARTIALLY_REFUNDED'] } }, orderBy: { createdAt: 'desc' }, take: 30 }) : [];
    for (const r of pays) out.push({ id: r.id, kind: 'PAYMENT', personKey: p.key, at: r.capturedAt ?? r.createdAt, status: r.status, amountMinor: r.amountMinor, currency: r.currency, facilityRef: r.clinicId });
    return out;
  }

  /**
   * The advanced aggregate: appointments, documents, payments, reminders, insurance expiry, requests and schedule conflicts across every person the actor may reach.
   * Hidden people are absent, never counted, never named, and never explain a conflict or a total.
   */
  async overview(actorSub: string, q: { person?: string } = {}) {
    await this.on();
    const now = new Date();
    const { people, facts } = await this.people(actorSub, now);
    if (q.person && !people.some((p) => p.key === q.person)) { await this.audit(actorSub, { ownerSub: actorSub, person: `req:${q.person.slice(0, 40)}`, role: 'UNKNOWN', action: 'FAMILY_HUB_OVERVIEW', outcome: 'DENIED', code: 'PERSON_NOT_AVAILABLE' }); throw UNAVAILABLE(); }
    const scope = q.person ? people.filter((p) => p.key === q.person) : people;
    const raw = (await Promise.all(scope.map((p) => this.gather(p, now)))).flat();
    const ov = buildOverview(people, raw, { person: q.person ?? null, now });
    const labels = await this.labels(scope, facts);
    const pending = await this.pendingRequests(actorSub, now);
    for (const p of scope) await this.audit(actorSub, { ownerSub: p.ownerSub, person: p.dependantId ? `dep:${p.dependantId}` : `sub:${p.ownerSub}`, role: p.relation, action: 'FAMILY_HUB_VIEW', outcome: 'ALLOWED', grantId: p.grantId });
    return { ...ov, people: ov.people.map((p) => ({ ...p, label: labels[p.key] })), delegationRequests: pending, activeSubject: q.person ?? null, generatedAt: now.toISOString() };
  }

  /** Requests waiting for THIS actor to answer: delegation invitations and guardian or payer invitations. Nobody else's are ever listed. */
  async pendingRequests(actorSub: string, now: Date) {
    const [grants, auths] = await Promise.all([
      this.prisma.careFamilyGrant.findMany({ where: { memberSub: actorSub, status: 'PENDING', expiresAt: { gt: now } }, take: 20 }),
      this.prisma.familyAuthority.findMany({ where: { holderSub: actorSub, status: 'PENDING', kind: { in: ['CO_GUARDIAN', 'PAYER'] } }, take: 20 }),
    ]);
    return [
      ...grants.map((g) => ({ id: g.id, type: 'DELEGATION', scopes: g.scopes, expiresAt: g.expiresAt.toISOString() })),
      ...auths.filter((a) => !a.expiresAt || a.expiresAt > now).map((a) => ({ id: a.id, type: a.kind, permissions: a.permissions, expiresAt: a.expiresAt?.toISOString() ?? null })),
    ];
  }

  private perm(p: string): FamilyPermission {
    if (!(PERMISSIONS as readonly string[]).includes(p)) throw badRequest('PERMISSION_INVALID', 'Unknown permission');
    return p as FamilyPermission;
  }

  /**
   * Before every add, upload, share or pay: who is the active subject and may the actor do this for them now.
   * With several people reachable the subject must be named. Not reachable and not existing answer the same 404.
   */
  async preflight(actorSub: string, i: { person?: string; permission: string; stamp?: string }) {
    await this.on();
    const perm = this.perm(i.permission);
    const { people, facts } = await this.people(actorSub);
    const d = authorize(people, i.person, perm, { stamp: i.stamp, requireSubject: true });
    const person = d.person;
    await this.audit(actorSub, { ownerSub: person?.ownerSub ?? actorSub, person: person ? (person.dependantId ? `dep:${person.dependantId}` : `sub:${person.ownerSub}`) : `req:${(i.person ?? '').slice(0, 40)}`, role: person?.relation ?? 'UNKNOWN', action: `FAMILY_HUB_${perm}`, outcome: d.allowed ? 'ALLOWED' : 'DENIED', code: d.allowed ? undefined : d.code, grantId: person?.grantId });
    if (d.code === 'PERSON_NOT_AVAILABLE') throw UNAVAILABLE();
    if (d.code === 'ACTIVE_SUBJECT_REQUIRED') throw badRequest('ACTIVE_SUBJECT_REQUIRED', 'Choose who this is for');
    if (d.code === 'STAMP_STALE') throw conflict('AUTHORITY_CHANGED', 'Your access for this person changed. Reload before continuing.', { clearCaches: true });
    if (!d.allowed) throw forbidden('PERMISSION_NOT_GRANTED', 'You do not have this permission for this person');
    const labels = await this.labels([d.person!], facts);
    return { allowed: true, subject: { key: d.person!.key, relation: d.person!.relation, label: labels[d.person!.key] }, stamp: stampOf(d.person!) };
  }

  /**
   * Queued or in-flight actions are re-checked against the rows as they are now (offline queue, a file left open, a retry). Denials give a closed code only, and a person
   * the actor cannot reach is `PERSON_NOT_AVAILABLE` exactly like one that does not exist. `clearCaches` tells the client to drop everything it holds for that person.
   */
  async recheck(actorSub: string, actions: QueuedAction[]) {
    await this.on();
    if (actions.length > 50) throw badRequest('TOO_MANY_ACTIONS', 'At most 50 queued actions');
    const { people } = await this.people(actorSub);
    const results = actions.map((a) => {
      const perm = (PERMISSIONS as readonly string[]).includes(a.permission) ? (a.permission as FamilyPermission) : null;
      if (!perm) return { id: a.id, allowed: false, code: 'PERMISSION_NOT_GRANTED', clearCaches: true };
      const d = authorize(people, a.person, perm, { stamp: a.stamp, requireSubject: true });
      return { id: a.id, allowed: d.allowed, code: d.code, clearCaches: !d.allowed && d.code !== 'ACTIVE_SUBJECT_REQUIRED' };
    });
    const bad = results.filter((r) => !r.allowed).length;
    if (bad) await this.audit(actorSub, { ownerSub: actorSub, person: `sub:${actorSub}`, role: 'SELF', action: 'FAMILY_HUB_RECHECK', outcome: 'DENIED', code: `${bad}_OF_${results.length}` });
    return { results, stampNow: Object.fromEntries(people.map((p) => [p.key, stampOf(p)])) };
  }

  // ───────────── managing who may act ─────────────

  private async holderByPhone(ownerSub: string, rawPhone: string): Promise<{ sub: string | null; masked: string }> {
    const phone = rawPhone.replace(/[\s-]/g, '');
    if (!/^\+[1-9]\d{7,14}$/.test(phone)) throw badRequest('INVALID_PHONE', 'Use the international format, for example +201001234567');
    const m = await this.prisma.patientProfile.findFirst({ where: { phone, deletedAt: null }, select: { sub: true } });
    return { sub: m && m.sub !== ownerSub ? m.sub : null, masked: `${phone.slice(0, 4)}****${phone.slice(-2)}` };
  }

  /** The primary, verified guardian invites a second guardian or a payer for a dependant. The same answer whether or not the number has an account. */
  async inviteForDependant(actorSub: string, dependantId: string, b: { kind: 'CO_GUARDIAN' | 'PAYER'; phone: string; permissions: string[]; days: number }) {
    await this.on();
    const { people } = await this.people(actorSub);
    const me = people.find((p) => p.key === `dep:${dependantId}`);
    if (!me || me.relation !== 'GUARDIAN') throw UNAVAILABLE();
    if (!me.verified) throw forbidden('GUARDIAN_NOT_VERIFIED', 'Guardian verification is required before giving others access');
    const v = validateInvite(b.kind, b.permissions, b.days);
    if (!v.ok) throw badRequest(v.code, 'Invalid permissions or term');
    const h = await this.holderByPhone(actorSub, b.phone);
    if (h.sub) {
      const open = await this.prisma.familyAuthority.findFirst({ where: { kind: b.kind, dependantId, holderSub: h.sub, status: { in: ['PENDING', 'ACTIVE'] } } });
      if (!open) await this.prisma.familyAuthority.create({ data: { id: newId('kx_fa_'), kind: b.kind, dependantId, ownerSub: actorSub, holderSub: h.sub, holderPhoneMasked: h.masked, permissions: v.permissions, expiresAt: new Date(Date.now() + b.days * D) } });
    }
    await this.audit(actorSub, { ownerSub: actorSub, person: `dep:${dependantId}`, role: 'GUARDIAN', action: `FAMILY_HUB_INVITE_${b.kind}`, outcome: 'ALLOWED' });
    return { status: 'INVITED', holderPhoneMasked: h.masked };
  }

  /** An adult asks a friend or relative to pay for their care: PAY only, no clinical access. */
  async invitePayer(actorSub: string, b: { phone: string; days: number }) {
    await this.on();
    const v = validateInvite('PAYER', ['PAY'], b.days);
    if (!v.ok) throw badRequest(v.code, 'Invalid term');
    const h = await this.holderByPhone(actorSub, b.phone);
    if (h.sub) {
      const open = await this.prisma.familyAuthority.findFirst({ where: { kind: 'PAYER', dependantId: null, ownerSub: actorSub, holderSub: h.sub, status: { in: ['PENDING', 'ACTIVE'] } } });
      if (!open) await this.prisma.familyAuthority.create({ data: { id: newId('kx_fa_'), kind: 'PAYER', ownerSub: actorSub, holderSub: h.sub, holderPhoneMasked: h.masked, permissions: ['PAY'], expiresAt: new Date(Date.now() + b.days * D) } });
    }
    await this.audit(actorSub, { ownerSub: actorSub, person: `sub:${actorSub}`, role: 'SELF', action: 'FAMILY_HUB_INVITE_PAYER', outcome: 'ALLOWED' });
    return { status: 'INVITED', holderPhoneMasked: h.masked };
  }

  async respond(actorSub: string, id: string, accept: boolean) {
    await this.on();
    const a = await this.prisma.familyAuthority.findFirst({ where: { id, holderSub: actorSub, status: 'PENDING' } });
    if (!a || (a.expiresAt && a.expiresAt <= new Date())) throw notFound('REQUEST_NOT_FOUND', 'Unknown request');
    await this.prisma.familyAuthority.update({ where: { id }, data: accept ? { status: 'ACTIVE', acceptedAt: new Date(), version: { increment: 1 } } : { status: 'REVOKED', revokedAt: new Date(), version: { increment: 1 } } });
    await this.audit(actorSub, { ownerSub: a.ownerSub, person: a.dependantId ? `dep:${a.dependantId}` : `sub:${a.ownerSub}`, role: a.kind, action: accept ? 'FAMILY_HUB_ACCEPT' : 'FAMILY_HUB_DECLINE', outcome: 'ALLOWED' });
    return { id, status: accept ? (a.kind === 'CO_GUARDIAN' ? 'ACTIVE_AWAITING_VERIFICATION' : 'ACTIVE') : 'DECLINED' };
  }

  /** Immediate: the next request of the holder is refused and their queued actions fail the recheck. */
  async revoke(actorSub: string, id: string) {
    await this.on();
    const a = await this.prisma.familyAuthority.findUnique({ where: { id } });
    if (!a || (a.ownerSub !== actorSub && a.holderSub !== actorSub) || a.kind === 'DELEGATE_OVERLAY') throw notFound('AUTHORITY_NOT_FOUND', 'Unknown authority');
    await this.prisma.familyAuthority.updateMany({ where: { id, status: { in: ['PENDING', 'ACTIVE'] } }, data: { status: 'REVOKED', revokedAt: new Date(), version: { increment: 1 } } });
    await this.audit(actorSub, { ownerSub: a.ownerSub, person: a.dependantId ? `dep:${a.dependantId}` : `sub:${a.ownerSub}`, role: a.ownerSub === actorSub ? 'SELF' : a.kind, action: 'FAMILY_HUB_REVOKE', outcome: 'ALLOWED' });
    return { id, status: 'REVOKED' };
  }

  /** The owner of a delegation chooses book, pay and reshare separately. View stays the delegation's own scopes. */
  async setDelegatePermissions(actorSub: string, grantId: string, permissions: string[]) {
    await this.on();
    const p = validateOverlay(permissions);
    if (!p) throw badRequest('PERMISSIONS_INVALID', 'Choose from book, pay and reshare');
    const g = await this.prisma.careFamilyGrant.findFirst({ where: { id: grantId, ownerSub: actorSub, status: { in: ['PENDING', 'ACTIVE'] }, revokedAt: null } });
    if (!g) throw notFound('GRANT_NOT_FOUND', 'Unknown grant');
    const cur = await this.prisma.familyAuthority.findFirst({ where: { kind: 'DELEGATE_OVERLAY', grantId, status: 'ACTIVE' } });
    if (cur) await this.prisma.familyAuthority.update({ where: { id: cur.id }, data: { permissions: p, expiresAt: g.expiresAt, version: { increment: 1 } } });
    else await this.prisma.familyAuthority.create({ data: { id: newId('kx_fa_'), kind: 'DELEGATE_OVERLAY', grantId, ownerSub: actorSub, holderSub: g.memberSub, permissions: p, status: 'ACTIVE', expiresAt: g.expiresAt } });
    await this.audit(actorSub, { ownerSub: actorSub, person: `sub:${actorSub}`, role: 'SELF', action: 'FAMILY_HUB_DELEGATE_PERMISSIONS', outcome: 'ALLOWED', grantId });
    return { grantId, permissions: p };
  }

  async authorities(actorSub: string) {
    await this.on();
    const now = new Date();
    const [given, received] = await Promise.all([
      this.prisma.familyAuthority.findMany({ where: { ownerSub: actorSub, kind: { in: ['CO_GUARDIAN', 'PAYER'] } }, orderBy: { createdAt: 'desc' }, take: 100 }),
      this.prisma.familyAuthority.findMany({ where: { holderSub: actorSub, kind: { in: ['CO_GUARDIAN', 'PAYER'] } }, orderBy: { createdAt: 'desc' }, take: 100 }),
    ]);
    const view = (a: (typeof given)[number]) => ({ id: a.id, kind: a.kind, dependantId: a.dependantId, permissions: a.permissions, status: a.revokedAt ? 'REVOKED' : a.expiresAt && a.expiresAt <= now ? 'EXPIRED' : a.status, verified: !!a.verifiedAt, expiresAt: a.expiresAt?.toISOString() ?? null });
    return { given: given.map((a) => ({ ...view(a), holderPhoneMasked: a.holderPhoneMasked })), received: received.map(view) };
  }

  // ───────────── Kiorly operations ─────────────

  /** Operations record that evidence of guardianship was seen. Until then a second guardian holds nothing. */
  async verify(opsSub: string, id: string, evidenceRef: string) {
    await this.on();
    if (!/^[A-Za-z0-9:_./-]{3,120}$/.test(evidenceRef)) throw badRequest('EVIDENCE_REF_INVALID', 'Give a document reference, not the document');
    const r = await this.prisma.familyAuthority.updateMany({ where: { id, kind: 'CO_GUARDIAN', status: 'ACTIVE', verifiedAt: null }, data: { verifiedAt: new Date(), verifiedBy: opsSub, evidenceRef, version: { increment: 1 } } });
    if (!r.count) throw notFound('AUTHORITY_NOT_FOUND', 'No accepted guardian request is waiting for verification');
    return { id, verified: true };
  }

  async pendingVerification() {
    await this.on();
    const rows = await this.prisma.familyAuthority.findMany({ where: { kind: 'CO_GUARDIAN', status: 'ACTIVE', verifiedAt: null }, orderBy: { createdAt: 'asc' }, take: 200 });
    return rows.map((a) => ({ id: a.id, dependantId: a.dependantId, acceptedAt: a.acceptedAt?.toISOString() ?? null, permissions: a.permissions }));
  }
}
