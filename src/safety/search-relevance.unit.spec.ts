import { mapSymptomToSpecialties } from './symptoms';
import { HELD_OUT_QUERIES, RELEVANCE_QUERIES } from './search-relevance.fixture';

/** Measures the keyword routing and fails when it gets worse. The figures describe this labelled set only, not real patient traffic. */
describe('specialty routing relevance (V4.3 section 70)', () => {
  const rows = RELEVANCE_QUERIES.map(([q, want]) => ({ q, want, got: mapSymptomToSpecialties(q) }));
  const rate = (n: number) => n / rows.length;
  it('reports the held-out queries separately, and an English word never matches inside another word', () => {
    const hit = HELD_OUT_QUERIES.filter(([q, want]) => mapSymptomToSpecialties(q)[0] === want).length / HELD_OUT_QUERIES.length;
    process.stdout.write(`relevance held-out n=${HELD_OUT_QUERIES.length} top1=${hit.toFixed(3)}\n`);
    expect(hit).toBeGreaterThanOrEqual(0.75);
    expect(mapSymptomToSpecialties('acne treatment')).not.toContain('ent');
    expect(mapSymptomToSpecialties('appointment')).toEqual([]);
  });

  it('routes the labelled queries to the expected specialty', () => {
    const top1 = rate(rows.filter((r) => r.got[0] === r.want).length), top3 = rate(rows.filter((r) => r.got.slice(0, 3).includes(r.want)).length);
    const misses = rows.filter((r) => r.got[0] !== r.want).map((r) => `${r.q} → ${r.got.slice(0, 3).join(',') || 'nothing'} (want ${r.want})`);
    process.stdout.write(`relevance n=${rows.length} top1=${top1.toFixed(3)} top3=${top3.toFixed(3)}\n${misses.join('\n')}\n`);
    expect(top1).toBeGreaterThanOrEqual(0.95);
    expect(top3).toBeGreaterThanOrEqual(0.97);
  });
});
