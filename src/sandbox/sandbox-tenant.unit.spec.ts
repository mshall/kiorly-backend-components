import { applyPersona, applyPicks, applyReset, conversionPreview, isExpired, newTenant, readTenant, remaining, SANDBOX_MAX_RESETS, SANDBOX_MAX_STEPS, SANDBOX_TTL_MS, SECTOR_JOIN } from './sandbox-tenant';

const t0 = new Date('2026-12-15T10:00:00Z');
const fresh = () => newTenant(t0, 'a1b2c3d4');
const ok = (o: ReturnType<typeof applyPicks>) => { if (!o.ok) throw new Error(o.reason); return o.tenant; };

describe('sandbox tenant (V5-03)', () => {
  it('is synthetic, TTL-bound and has delivery and real payments hard-off', () => {
    const t = fresh();
    expect(t.id).toMatch(/^SYN-TENANT-/); expect(t.flags).toEqual({ externalDeliveryEnabled: false, realPaymentsEnabled: false });
    expect(Date.parse(t.expiresAt) - t0.getTime()).toBe(SANDBOX_TTL_MS);
    expect(isExpired(t, new Date(t0.getTime() + SANDBOX_TTL_MS - 1))).toBe(false); expect(isExpired(t, new Date(t0.getTime() + SANDBOX_TTL_MS))).toBe(true);
  });
  it('counts growth against the step quota, shrinking is free, and refuses past the quota', () => {
    let t = ok(applyPicks(fresh(), 'clinic', ['a', 'b', 'c'], t0)); expect(t.stepsUsed).toBe(3);
    t = ok(applyPicks(t, 'clinic', ['a'], t0)); expect(t.stepsUsed).toBe(3);
    let big = { ...fresh(), stepsUsed: SANDBOX_MAX_STEPS - 1 };
    expect(applyPicks(big, 'lab', ['x', 'y'], t0)).toEqual({ ok: false, reason: 'STEP_QUOTA' });
    expect(remaining(big).steps).toBe(1);
  });
  it('refuses bad sectors, bad option ids, too many picks, bad personas and expired tenants', () => {
    expect(applyPicks(fresh(), 'dentist', [], t0)).toEqual({ ok: false, reason: 'BAD_SECTOR' });
    expect(applyPicks(fresh(), 'clinic', ['<script>'], t0)).toEqual({ ok: false, reason: 'BAD_PICKS' });
    expect(applyPicks(fresh(), 'clinic', Array.from({ length: 13 }, (_, i) => `p${i}`), t0)).toEqual({ ok: false, reason: 'BAD_PICKS' });
    expect(applyPersona(fresh(), 'admin', t0)).toEqual({ ok: false, reason: 'BAD_PERSONA' });
    const late = new Date(t0.getTime() + SANDBOX_TTL_MS + 1);
    expect(applyPicks(fresh(), 'clinic', ['a'], late)).toEqual({ ok: false, reason: 'EXPIRED' }); expect(applyReset(fresh(), late)).toEqual({ ok: false, reason: 'EXPIRED' });
  });
  it('reset wipes the fixtures, keeps the tenant id and is quota-limited', () => {
    let t = ok(applyPicks(fresh(), 'clinic', ['a'], t0)); const id = t.id;
    t = ok(applyReset(t, t0)); expect(t.sectors).toEqual({}); expect(t.id).toBe(id); expect(t.resetsUsed).toBe(1);
    expect(applyReset({ ...t, resetsUsed: SANDBOX_MAX_RESETS }, t0)).toEqual({ ok: false, reason: 'RESET_QUOTA' });
  });
  it('conversion preview copies only allowlisted join configuration of worked sectors', () => {
    let t = ok(applyPicks(fresh(), 'pharmacy', ['secret-pick'], t0)); t = ok(applyPersona(t, 'pharmacist', t0));
    const p = conversionPreview(t);
    expect(p.copied).toEqual([SECTOR_JOIN.pharmacy]); expect(Object.keys(p.copied[0]!).sort()).toEqual(['module', 'product', 'type']);
    expect(JSON.stringify(p.copied)).not.toMatch(/secret-pick|pharmacist|SYN-TENANT/);
    expect(conversionPreview(fresh()).copied).toEqual([]);
  });
  it('a damaged stored row reads as absent; flags can never be turned on by storage', () => {
    expect(readTenant(null)).toBeNull(); expect(readTenant({ id: 'x' })).toBeNull();
    const evil = { ...fresh(), flags: { externalDeliveryEnabled: true, realPaymentsEnabled: true } };
    expect(readTenant(evil)!.flags).toEqual({ externalDeliveryEnabled: false, realPaymentsEnabled: false });
  });
});
