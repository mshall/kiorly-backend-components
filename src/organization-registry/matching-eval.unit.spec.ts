import { candidatePairs, type MatchRecord } from './matching';

/**
 * Matching evaluation on SYNTHETIC data only (deterministic generator, no real person or organization). Truth is known by construction, so precision and
 * recall per candidate strength are exact. The figures are quoted in Docs/IDENTITY_MATCHING_EVALUATION.md; they say nothing about real registry data.
 */
const FIRST: Array<[string, string]> = [['Ahmed', 'أحمد'], ['Mona', 'منى'], ['Youssef', 'يوسف'], ['Sara', 'سارة'], ['Omar', 'عمر'], ['Hala', 'هالة'], ['Karim', 'كريم'], ['Nour', 'نور'], ['Tarek', 'طارق'], ['Dina', 'دينا']];
const LAST: Array<[string, string]> = [['Hassan', 'حسن'], ['Fahmy', 'فهمي'], ['Saleh', 'صالح'], ['Mansour', 'منصور'], ['Aziz', 'عزيز'], ['Nabil', 'نبيل'], ['Fouad', 'فؤاد'], ['Rashed', 'راشد'], ['Salem', 'سالم'], ['Kamal', 'كمال']];
const SPECIALTY = ['CARDIOLOGY', 'ORTHOPEDICS', 'DERMATOLOGY', 'SURGERY'];

type Row = MatchRecord & { truth: string };
function generate(people: number) {
  const rows: Row[] = [];
  const person = (i: number) => {
    const [f, fa] = FIRST[i % 10]!; const [l, la] = LAST[Math.floor(i / 10) % 10]!; const [m] = LAST[Math.floor(i / 100) % 10]!;
    return { nameEn: `${f} ${m} ${l}`, nameAr: `${fa} ${la} ${i % 100 === i ? '' : m}`.trim(), specialty: SPECIALTY[i % 4]! };
  };
  const add = (id: string, truth: string, p: ReturnType<typeof person>, licenceNumber: string, extra: Partial<Row> = {}) =>
    rows.push({ id, truth, market: 'EG', licenceAuthority: 'EMS', licenceNumber, ...p, ...extra });
  for (let i = 0; i < people; i++) {
    const p = person(i); const licence = `LIC-${10000 + i}`;
    add(`r${i}a`, `p${i}`, p, licence);
    // The same person entered twice, in the ways registries actually differ.
    if (i % 5 === 0) add(`r${i}b`, `p${i}`, p, licence.replace('-', ' ').toLowerCase()); // identifier formatted differently
    else if (i % 5 === 1) add(`r${i}b`, `p${i}`, { ...p, nameEn: `Dr. ${p.nameEn.toUpperCase()}` }, `OLD-${i}`); // other number, same name
    else if (i % 5 === 2) add(`r${i}b`, `p${i}`, { ...p, nameEn: p.nameEn.replace('Youssef', 'Yousef').replace('Ahmed', 'Ahmad'), nameAr: p.nameAr.replace('أ', 'ا') }, `OLD-${i}`); // transliteration
    else if (i % 5 === 3 && i % 15 === 3) add(`r${i}b`, `p${i}`, { ...p, specialty: SPECIALTY[(i + 1) % 4]! }, `OLD-${i}`); // other specialty: out of name scope
  }
  // Different people who share a name and specialty: a candidate here is a false positive a person must dismiss.
  for (let i = 0; i < people; i += 20) add(`h${i}`, `other${i}`, person(i), `HOM-${i}`);
  return rows;
}

function evaluate(rows: Row[]) {
  const truth = new Map(rows.map((r) => [r.id, r.truth]));
  const pairs = candidatePairs('PRACTITIONER', rows, []);
  const same = (p: { aId: string; bId: string }) => truth.get(p.aId) === truth.get(p.bId);
  const groups = new Map<string, number>();
  for (const r of rows) groups.set(r.truth, (groups.get(r.truth) ?? 0) + 1);
  const truePairs = [...groups.values()].reduce((n, g) => n + (g * (g - 1)) / 2, 0);
  const of = (s: 'STRONG' | 'WEAK') => { const x = pairs.filter((p) => p.strength === s); return { pairs: x.length, correct: x.filter(same).length }; };
  return { records: rows.length, truePairs, strong: of('STRONG'), weak: of('WEAK'), found: pairs.filter(same).length };
}

describe('duplicate candidate evaluation on synthetic practitioners', () => {
  const result = evaluate(generate(600));
  it('never proposes a STRONG candidate for two different people', () => {
    expect(result.strong.correct).toBe(result.strong.pairs);
  });
  it('reports the measured figures', () => {
    // Quoted in Docs/IDENTITY_MATCHING_EVALUATION.md; update both together when matching changes.
    expect(result).toMatchSnapshot();
  });
});
