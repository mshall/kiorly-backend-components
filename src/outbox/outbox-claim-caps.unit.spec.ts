import { claimBatch, expireExhaustedOutboxLeases } from './outbox-claim';

function capture() {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  return { calls, client: { $queryRawUnsafe: async (sql: string, ...params: unknown[]) => { calls.push({ sql, params }); return [] as any; } } };
}
const flat = (s: string) => s.replace(/\s+/g, ' ');

describe('P12-02-4b claim SQL reads a per-type attempt cap in BOTH clauses and in the expiry', () => {
  it('no overrides: the SQL and the parameters are identical to today (default behaviour unchanged)', async () => {
    const { calls, client } = capture();
    await claimBatch(client, { limit: 10, leaseMs: 60_000, owner: 'o', token: 't', caps: { fallback: 8, byType: {} }, fair: true });
    const { sql, params } = calls[0]!;
    expect(params).toEqual([10, 'o', 't', 60_000, 8]);
    expect(flat(sql)).toContain('AND attempts < $5');
    expect(flat(sql)).toContain('AND o.attempts < $5');
    expect(sql).not.toMatch(/unnest/i);
  });

  it('an omitted caps option means cap 8, as before', async () => {
    const { calls, client } = capture();
    await claimBatch(client, { limit: 1, leaseMs: 1000, owner: 'o', token: 't', fair: false });
    expect(calls[0]!.params).toEqual([1, 'o', 't', 1000, 8]);
  });

  it('with overrides, the due-row clause AND the fair-claim clause (outbox-claim.ts:184) both use the per-type cap, from the same parameters', async () => {
    const { calls, client } = capture();
    await claimBatch(client, { limit: 10, leaseMs: 60_000, owner: 'o', token: 't', fair: true, caps: { fallback: 8, byType: { 'svc.port.notify.sendDirect:hour': 18, 'svc.port.notify.sendDirect:notice': 49 } } });
    const { sql, params } = calls[0]!;
    const s = flat(sql);
    expect(params.slice(0, 5)).toEqual([10, 'o', 't', 60_000, 8]);
    expect(params[5]).toEqual(['svc.port.notify.sendDirect:hour', 'svc.port.notify.sendDirect:notice']);
    expect(params[6]).toEqual(['18', '49']);
    expect(params).toHaveLength(7);
    expect(s).toMatch(/AND attempts < COALESCE\(\(SELECT t\.cap::int FROM unnest\(\$6::text\[\], \$7::text\[\]\) AS t\(ty, cap\) WHERE t\.ty = type\), \$5::int\)/);
    expect(s).toMatch(/AND o\.attempts < COALESCE\(\(SELECT t\.cap::int FROM unnest\(\$6::text\[\], \$7::text\[\]\) AS t\(ty, cap\) WHERE t\.ty = o\.type\), \$5::int\)/);
    expect(s).not.toMatch(/attempts < \$5(?!::)/); // no clause is left on the global cap
  });

  it('the non-fair (ops replay, limit 1) variant reads the per-type cap too', async () => {
    const { calls, client } = capture();
    await claimBatch(client, { limit: 1, leaseMs: 1000, owner: 'o', token: 't', fair: false, ids: ['r1'], caps: { fallback: 8, byType: { a: 18 } } });
    const s = flat(calls[0]!.sql);
    expect(s).toMatch(/AND attempts < COALESCE\(/);
    expect(s).not.toMatch(/attempts < \$5(?!::)/);
  });

  it('expireExhaustedOutboxLeases: a number keeps today\'s statement; caps read the per-type cap', async () => {
    const a = capture();
    await expireExhaustedOutboxLeases(a.client, 8);
    expect(a.calls[0]!.params).toEqual([8]);
    expect(flat(a.calls[0]!.sql)).toContain('attempts >= $1');

    const b = capture();
    await expireExhaustedOutboxLeases(b.client, { fallback: 8, byType: { a: 18 } }, 'all', ['a', 'b']);
    const s = flat(b.calls[0]!.sql);
    expect(s).toMatch(/attempts >= COALESCE\(\(SELECT t\.cap::int FROM unnest\(\$2::text\[\], \$3::text\[\]\) AS t\(ty, cap\) WHERE t\.ty = type\), \$1::int\)/);
    expect(b.calls[0]!.params).toEqual([8, ['a'], ['18'], ['a', 'b']]);
  });
});
