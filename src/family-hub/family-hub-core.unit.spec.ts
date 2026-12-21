import {
  authorize, buildOverview, findConflicts, majorityAt, resolvePeople, stampOf, validateInvite, validateOverlay,
  type AuthorityFact, type AuthorityFacts, type DependantFact, type GrantFact, type RawFamilyItem,
} from './family-hub-core';

const NOW = new Date('2027-03-01T10:00:00Z');
const H = 3_600_000;
const D = 24 * H;
const dep = (o: Partial<DependantFact> = {}): DependantFact => ({ id: 'dep1', guardianSub: 'mum', nameEn: 'Synthetic Child', nameAr: null, dateOfBirth: new Date('2018-01-01'), evidence: 'ev:birth-cert', expiresAt: null, deletedAt: null, ...o });
const auth = (o: Partial<AuthorityFact> = {}): AuthorityFact => ({ id: 'fa1', kind: 'CO_GUARDIAN', dependantId: 'dep1', grantId: null, ownerSub: 'mum', holderSub: 'dad', permissions: ['VIEW', 'BOOK', 'PAY', 'RESHARE'], status: 'ACTIVE', verifiedAt: new Date('2027-02-01'), expiresAt: new Date(NOW.getTime() + 30 * D), revokedAt: null, version: 1, ...o });
const grant = (o: Partial<GrantFact> = {}): GrantFact => ({ id: 'g1', ownerSub: 'dad', memberSub: 'mum', scope: 'VIEW', scopes: ['VISITS', 'RESULTS'], status: 'ACTIVE', expiresAt: new Date(NOW.getTime() + 10 * D), revokedAt: null, ...o });
const facts = (actorSub: string, o: Partial<AuthorityFacts> = {}): AuthorityFacts => ({ actorSub, dependants: [], grants: [], authorities: [], ...o });
const keys = (f: AuthorityFacts) => resolvePeople(f, NOW).map((p) => p.key);
const find = (f: AuthorityFacts, key: string) => resolvePeople(f, NOW).find((p) => p.key === key);
const perms = (f: AuthorityFacts, key: string) => [...(find(f, key)?.permissions ?? [])].sort();

describe('family hub: who may act for whom', () => {
  it('SELF is always present with every permission and nobody else is implied', () => {
    expect(keys(facts('mum'))).toEqual(['self']);
    expect(perms(facts('mum'), 'self')).toEqual(['BOOK', 'PAY', 'RESHARE', 'VIEW']);
  });

  it('a verified primary guardian holds all four; an unverified one holds VIEW only (book, pay and reshare need verification)', () => {
    expect(perms(facts('mum', { dependants: [dep()] }), 'dep:dep1')).toEqual(['BOOK', 'PAY', 'RESHARE', 'VIEW']);
    const p = find(facts('mum', { dependants: [dep({ evidence: null })] }), 'dep:dep1')!;
    expect([...p.permissions]).toEqual(['VIEW']);
    expect(p.limits).toContain('GUARDIAN_NOT_VERIFIED');
  });

  describe('two guardians', () => {
    const f = (a: Partial<AuthorityFact> = {}) => facts('dad', { dependants: [dep()], authorities: [auth(a)] });
    it('a second guardian holds exactly the recorded permissions once accepted AND verified', () => {
      expect(perms(f({ permissions: ['VIEW', 'PAY'] }), 'dep:dep1')).toEqual(['PAY', 'VIEW']);
      expect(find(f(), 'dep:dep1')!.relation).toBe('CO_GUARDIAN');
    });
    it('holds nothing while unverified, pending, revoked or expired', () => {
      expect(keys(f({ verifiedAt: null }))).toEqual(['self']);
      expect(keys(f({ status: 'PENDING' }))).toEqual(['self']);
      expect(keys(f({ status: 'REVOKED', revokedAt: NOW }))).toEqual(['self']);
      expect(keys(f({ expiresAt: new Date(NOW.getTime() - 1) }))).toEqual(['self']);
    });
    it('the primary guardian and the second guardian are independent: revoking one leaves the other', () => {
      const dad = facts('dad', { dependants: [dep()], authorities: [auth({ status: 'REVOKED', revokedAt: NOW })] });
      const mum = facts('mum', { dependants: [dep()], authorities: [auth({ status: 'REVOKED', revokedAt: NOW })] });
      expect(keys(dad)).toEqual(['self']);
      expect(keys(mum)).toEqual(['self', 'dep:dep1']);
    });
  });

  describe('payer without clinical access', () => {
    const payer = auth({ id: 'fa2', kind: 'PAYER', holderSub: 'aunt', permissions: ['PAY'], verifiedAt: null });
    it('can pay for a dependant but cannot view, book or reshare', () => {
      const f = facts('aunt', { dependants: [dep()], authorities: [payer] });
      const p = find(f, 'dep:dep1')!;
      expect(p.relation).toBe('PAYER');
      expect([...p.permissions]).toEqual(['PAY']);
      expect(authorize(resolvePeople(f, NOW), 'dep:dep1', 'PAY').allowed).toBe(true);
      for (const x of ['VIEW', 'BOOK', 'RESHARE'] as const) expect(authorize(resolvePeople(f, NOW), 'dep:dep1', x)).toMatchObject({ allowed: false, code: 'PERMISSION_NOT_GRANTED' });
    });
    it('sees amounts and statuses of payments only: no appointment, document, reminder or insurance and no clinic or title', () => {
      const f = facts('aunt', { dependants: [dep()], authorities: [payer] });
      const people = resolvePeople(f, NOW);
      const raw: RawFamilyItem[] = [
        { id: 'a1', kind: 'APPOINTMENT', personKey: 'dep:dep1', at: new Date(NOW.getTime() + D), endsAt: new Date(NOW.getTime() + D + H), status: 'CONFIRMED', title: 'Paediatric visit', facilityRef: 'clinic_a' },
        { id: 'd1', kind: 'DOCUMENT', personKey: 'dep:dep1', at: NOW, status: 'LAB_RESULT', title: 'Blood test' },
        { id: 'p1', kind: 'PAYMENT', personKey: 'dep:dep1', at: NOW, status: 'HELD', title: 'Deposit', facilityRef: 'clinic_a', amountMinor: 50_000, currency: 'EGP' },
      ];
      const ov = buildOverview(people, raw, { now: NOW });
      expect(ov.items.map((i) => i.id)).toEqual(['p1']);
      expect(ov.items[0]).toMatchObject({ title: null, facilityRef: null, amountMinor: 50_000, currency: 'EGP' });
      expect(ov.totals).toMatchObject({ upcomingAppointments: 0, documents: 0, paymentsOutstanding: 1 });
    });
    it('an adult payer for another adult gets PAY only on that account, and not the owner\'s dependants', () => {
      const adultPayer = auth({ id: 'fa3', kind: 'PAYER', dependantId: null, ownerSub: 'dad', holderSub: 'aunt', permissions: ['PAY'], verifiedAt: null });
      const f = facts('aunt', { dependants: [dep({ guardianSub: 'dad' })], authorities: [adultPayer] });
      expect(keys(f)).toEqual(['self', 'pay:fa3']);
      expect([...find(f, 'pay:fa3')!.permissions]).toEqual(['PAY']);
    });
  });

  describe('minor age transition', () => {
    it('every guardian authority ends on the day of majority; nothing is silently extended', () => {
      const turns18 = dep({ dateOfBirth: new Date('2009-03-01T10:00:00Z') }); // 18th birthday is exactly NOW
      expect(majorityAt(turns18).toISOString()).toBe('2027-03-01T10:00:00.000Z');
      const before = new Date(NOW.getTime() - 1);
      expect(resolvePeople(facts('mum', { dependants: [turns18] }), before).map((p) => p.key)).toEqual(['self', 'dep:dep1']);
      expect(keys(facts('mum', { dependants: [turns18] }))).toEqual(['self']);
      expect(keys(facts('dad', { dependants: [turns18], authorities: [auth()] }))).toEqual(['self']);
      expect(keys(facts('aunt', { dependants: [turns18], authorities: [auth({ kind: 'PAYER', holderSub: 'aunt', permissions: ['PAY'], verifiedAt: null })] }))).toEqual(['self']);
    });
    it('the recorded age-of-majority date wins over the birthday, and a deleted dependant is gone', () => {
      expect(keys(facts('mum', { dependants: [dep({ expiresAt: new Date(NOW.getTime() - 1) })] }))).toEqual(['self']);
      expect(keys(facts('mum', { dependants: [dep({ deletedAt: NOW })] }))).toEqual(['self']);
    });
    it('a second guardian\'s own term is capped by the majority date', () => {
      const f = facts('dad', { dependants: [dep({ expiresAt: new Date(NOW.getTime() + 5 * D) })], authorities: [auth({ expiresAt: new Date(NOW.getTime() + 30 * D) })] });
      expect(find(f, 'dep:dep1')!.expiresAt).toBe(new Date(NOW.getTime() + 5 * D).toISOString());
    });
  });

  describe('delegation (an adult grant)', () => {
    it('VIEW only by default, limited to the granted categories, and the legacy pay right is kept without adding anything else', () => {
      const f = facts('mum', { grants: [grant()] });
      const p = find(f, 'grant:g1')!;
      expect([...p.permissions]).toEqual(['VIEW']);
      expect([...p.categories!].sort()).toEqual(['RESULTS', 'VISITS']);
      expect(perms(facts('mum', { grants: [grant({ scope: 'VIEW_AND_PAY' })] }), 'grant:g1')).toEqual(['PAY', 'VIEW']);
    });
    it('book, pay and reshare are separate switches set by the owner', () => {
      const overlay = auth({ id: 'ov1', kind: 'DELEGATE_OVERLAY', dependantId: null, grantId: 'g1', ownerSub: 'dad', holderSub: 'mum', permissions: ['BOOK'] });
      expect(perms(facts('mum', { grants: [grant()], authorities: [overlay] }), 'grant:g1')).toEqual(['BOOK', 'VIEW']);
      const all = auth({ ...overlay, permissions: ['BOOK', 'PAY', 'RESHARE'] });
      expect(perms(facts('mum', { grants: [grant()], authorities: [all] }), 'grant:g1')).toEqual(['BOOK', 'PAY', 'RESHARE', 'VIEW']);
    });
    it('is not transitive: the owner\'s dependants never come with a delegation', () => {
      const f = facts('mum', { grants: [grant()], dependants: [dep({ guardianSub: 'dad' })] });
      expect(keys(f)).toEqual(['self', 'grant:g1']);
    });
    it('expired, revoked or not yet accepted grants give nothing; so does a grant to somebody else', () => {
      expect(keys(facts('mum', { grants: [grant({ expiresAt: new Date(NOW.getTime() - 1) })] }))).toEqual(['self']);
      expect(keys(facts('mum', { grants: [grant({ status: 'REVOKED', revokedAt: NOW })] }))).toEqual(['self']);
      expect(keys(facts('mum', { grants: [grant({ status: 'PENDING' })] }))).toEqual(['self']);
      expect(keys(facts('other', { grants: [grant()] }))).toEqual(['self']);
    });
    it('an expired or revoked overlay never widens a grant', () => {
      const o = (x: Partial<AuthorityFact>) => auth({ id: 'ov1', kind: 'DELEGATE_OVERLAY', dependantId: null, grantId: 'g1', ownerSub: 'dad', holderSub: 'mum', permissions: ['BOOK', 'PAY'], ...x });
      expect(perms(facts('mum', { grants: [grant()], authorities: [o({ status: 'REVOKED' })] }), 'grant:g1')).toEqual(['VIEW']);
      expect(perms(facts('mum', { grants: [grant()], authorities: [o({ expiresAt: new Date(NOW.getTime() - 1) })] }), 'grant:g1')).toEqual(['VIEW']);
    });
  });
});

describe('family hub: authorize, stamps and revocation while a file is open', () => {
  const f = facts('mum', { dependants: [dep(), dep({ id: 'dep2', nameEn: 'Synthetic Sibling' })], grants: [grant()] });
  const people = resolvePeople(f, NOW);

  it('with several people reachable the active subject must be named (no silent default to self)', () => {
    expect(authorize(people, undefined, 'PAY', { requireSubject: true })).toMatchObject({ allowed: false, code: 'ACTIVE_SUBJECT_REQUIRED' });
    expect(authorize(people, 'dep:dep2', 'PAY', { requireSubject: true }).allowed).toBe(true);
    expect(authorize([people[0]], undefined, 'PAY', { requireSubject: true }).allowed).toBe(true); // one person: nothing to confuse
  });

  it('T02: a person that exists but is not yours and one that does not exist are the same answer', () => {
    const a = authorize(people, 'dep:somebody-elses-child', 'VIEW');
    const b = authorize(people, 'dep:does-not-exist', 'VIEW');
    expect(a).toEqual(b);
    expect(a).toMatchObject({ allowed: false, code: 'PERSON_NOT_AVAILABLE', person: null });
  });

  it('a permission that is missing is refused for a reachable person', () => {
    expect(authorize(people, 'grant:g1', 'RESHARE')).toMatchObject({ allowed: false, code: 'PERMISSION_NOT_GRANTED' });
    expect(authorize(people, 'grant:g1', 'VIEW').allowed).toBe(true);
  });

  it('revocation while a file is open: the stamp taken before no longer matches, the person is gone on the next read', () => {
    const open = authorize(people, 'grant:g1', 'VIEW');
    const stamp = stampOf(open.person!);
    expect(authorize(people, 'grant:g1', 'VIEW', { stamp }).allowed).toBe(true);
    const after = resolvePeople(facts('mum', { dependants: [dep(), dep({ id: 'dep2' })], grants: [grant({ status: 'REVOKED', revokedAt: NOW })] }), NOW);
    expect(authorize(after, 'grant:g1', 'VIEW', { stamp })).toMatchObject({ allowed: false, code: 'PERSON_NOT_AVAILABLE' });
  });

  it('a narrowed permission changes the stamp, so a queued action made under the wider one is rejected', () => {
    const wide = resolvePeople(facts('mum', { grants: [grant()], authorities: [auth({ id: 'ov1', kind: 'DELEGATE_OVERLAY', dependantId: null, grantId: 'g1', ownerSub: 'dad', holderSub: 'mum', permissions: ['BOOK'] })] }), NOW);
    const narrow = resolvePeople(facts('mum', { grants: [grant()], authorities: [auth({ id: 'ov1', kind: 'DELEGATE_OVERLAY', dependantId: null, grantId: 'g1', ownerSub: 'dad', holderSub: 'mum', permissions: [] })] }), NOW);
    const stamp = stampOf(wide.find((p) => p.key === 'grant:g1')!);
    expect(authorize(narrow, 'grant:g1', 'VIEW', { stamp })).toMatchObject({ allowed: false, code: 'STAMP_STALE' });
  });
});

describe('family hub: the advanced aggregate', () => {
  const at = (h: number) => new Date(NOW.getTime() + h * H);
  const appt = (id: string, key: string, h: number, len = 1, status = 'CONFIRMED'): RawFamilyItem => ({ id, kind: 'APPOINTMENT', personKey: key, at: at(h), endsAt: at(h + len), status, facilityRef: 'clinic_a' });

  it('only reachable people feed the aggregate: a hidden person\'s items, totals and conflicts never appear', () => {
    const people = resolvePeople(facts('mum', { dependants: [dep()] }), NOW);
    const raw = [appt('mine', 'self', 2), appt('kid', 'dep:dep1', 50), appt('hidden', 'dep:hidden', 2), appt('hidden2', 'grant:nope', 2, 3)];
    const ov = buildOverview(people, raw, { now: NOW });
    expect(ov.items.map((i) => i.id).sort()).toEqual(['kid', 'mine']);
    expect(ov.conflicts).toEqual([]); // 'hidden' overlaps 'mine' but is not visible, so it neither creates nor explains a conflict
    expect(ov.totals.upcomingAppointments).toBe(2);
    expect(JSON.stringify(ov)).not.toContain('hidden');
  });

  it('a delegate sees only the kinds the grant names, and the aggregate drops the rest', () => {
    const people = resolvePeople(facts('mum', { grants: [grant({ scopes: ['VISITS'] })] }), NOW);
    const raw: RawFamilyItem[] = [appt('v', 'grant:g1', 3), { id: 'doc', kind: 'DOCUMENT', personKey: 'grant:g1', at: NOW, status: 'LAB_RESULT' }, { id: 'pay', kind: 'PAYMENT', personKey: 'grant:g1', at: NOW, status: 'CAPTURED', amountMinor: 1 }];
    expect(buildOverview(people, raw, { now: NOW }).items.map((i) => i.id)).toEqual(['v']);
  });

  it('?person= narrows to one person and never leaks the others', () => {
    const people = resolvePeople(facts('mum', { dependants: [dep()] }), NOW);
    const ov = buildOverview(people, [appt('mine', 'self', 2), appt('kid', 'dep:dep1', 50)], { now: NOW, person: 'dep:dep1' });
    expect(ov.items.map((i) => i.id)).toEqual(['kid']);
    expect(ov.people.map((p) => p.key)).toEqual(['dep:dep1']);
  });

  it('flags a clash between two people the caregiver can reach, ignores cancelled ones and back-to-back visits', () => {
    const people = resolvePeople(facts('mum', { dependants: [dep()] }), NOW);
    const ov = buildOverview(people, [appt('a', 'self', 2, 2), appt('b', 'dep:dep1', 3, 1), appt('c', 'self', 4, 1), appt('x', 'dep:dep1', 2, 2, 'CANCELLED')], { now: NOW });
    expect(ov.conflicts).toEqual([{ a: 'a', b: 'b', samePerson: false, overlapMinutes: 60 }]);
    expect(findConflicts([])).toEqual([]);
  });

  it('keeps past and far-future appointments out, but keeps documents and expiring insurance', () => {
    const people = resolvePeople(facts('mum'), NOW);
    const raw: RawFamilyItem[] = [appt('past', 'self', -5), appt('far', 'self', 24 * 90), appt('soon', 'self', 5), { id: 'ins', kind: 'INSURANCE_EXPIRY', personKey: 'self', at: at(24 * 20), status: 'EXPIRING', title: 'Synthetic Insurer' }];
    const ov = buildOverview(people, raw, { now: NOW });
    expect(ov.items.map((i) => i.id)).toEqual(['soon', 'ins']);
    expect(ov.totals.insuranceExpiring).toBe(1);
  });
});

describe('family hub: invitations', () => {
  it('a payer is PAY only; a second guardian needs known permissions and a term of at most a year', () => {
    expect(validateInvite('PAYER', ['PAY'], 30)).toEqual({ ok: true, permissions: ['PAY'] });
    expect(validateInvite('PAYER', ['PAY', 'VIEW'], 30)).toMatchObject({ ok: false, code: 'PERMISSIONS_INVALID' });
    expect(validateInvite('CO_GUARDIAN', ['VIEW', 'BOOK'], 365)).toMatchObject({ ok: true });
    expect(validateInvite('CO_GUARDIAN', ['VIEW'], 366)).toMatchObject({ ok: false, code: 'DAYS_INVALID' });
    expect(validateInvite('CO_GUARDIAN', ['VIEW', 'VIEW'], 5)).toMatchObject({ ok: false, code: 'PERMISSIONS_INVALID' });
    expect(validateInvite('CO_GUARDIAN', ['ADMIN'], 5)).toMatchObject({ ok: false, code: 'PERMISSIONS_INVALID' });
    expect(validateInvite('CO_GUARDIAN', [], 5)).toMatchObject({ ok: false });
  });
  it('a delegate overlay never carries VIEW (that stays the delegation\'s own scopes)', () => {
    expect(validateOverlay(['BOOK', 'PAY'])).toEqual(['BOOK', 'PAY']);
    expect(validateOverlay(['VIEW'])).toBeNull();
    expect(validateOverlay(['BOOK', 'BOOK'])).toBeNull();
    expect(validateOverlay([])).toEqual([]);
  });
});
