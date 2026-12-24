import { describe, expect, it, beforeEach } from '@jest/globals';
import { PartnerRegistry } from './partners.service';
import { MARKETPLACE_OWNED_ACCESS_OPS, PROVIDER_OWNED_ACCESS_OPS, PROVIDER_OWNED_DELEGATES, buildAccess } from '../common/ports/owner-reads.port';
import { ZONE_READ_OWNER } from '../common/ports/owner-port-catalogue';
import { encryptField } from '../common/crypto';

/**
 * F-01 / D10 (W260): the partner registry is PROVIDER-owned. These tests run the registry over a fake provider database ONLY (no Marketplace binding exists at all), which is the Business
 * without Marketplace condition: inbound partner webhook authentication, outbound connection and onboarding writes must all work, and fail closed when the owner store cannot answer.
 * FIXTURE_TESTED (no database, synthetic keys only).
 */
type Row = { id: string; kind: string; name: string; baseUrl: string; clientKey: string; clientSecretEnc: string; webhookSecretEnc: string; active: boolean; labRegistrationId: string | null; createdAt: Date; updatedAt: Date };
const T0 = new Date('2026-12-25T10:00:00.000Z');

function fakeDb(rows: Row[], opts: { down?: boolean } = {}) {
  const guard = () => { if (opts.down) throw new Error('provider store unavailable'); };
  const match = (r: Row, w: Record<string, unknown> = {}) => Object.entries(w).every(([k, v]) => (r as unknown as Record<string, unknown>)[k] === v);
  const delegate = {
    findUnique: async ({ where }: { where: Record<string, unknown> }) => { guard(); return rows.find((r) => match(r, where)) ?? null; },
    findFirst: async ({ where }: { where?: Record<string, unknown> } = {}) => { guard(); return rows.filter((r) => match(r, where)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0] ?? null; },
    findMany: async ({ where }: { where?: Record<string, unknown> } = {}) => { guard(); return rows.filter((r) => match(r, where)); },
    count: async ({ where }: { where?: Record<string, unknown> } = {}) => { guard(); return rows.filter((r) => match(r, where)).length; },
    create: async ({ data }: { data: Partial<Row> & { id: string } }) => { guard(); const r = { labRegistrationId: null, createdAt: T0, updatedAt: T0, ...data } as Row; rows.push(r); return r; },
    update: async ({ where, data }: { where: { id: string }; data: Partial<Row> }) => { guard(); const r = rows.find((x) => x.id === where.id)!; for (const [k, v] of Object.entries(data)) if (v !== undefined) (r as unknown as Record<string, unknown>)[k] = v; return r; },
    upsert: async () => { guard(); return null; },
  };
  return { partnerRegistration: delegate };
}

const reg = (o: Partial<Row>): Row => ({ id: 'pr_pharmacy_a', kind: 'PHARMACY', name: 'Synthetic Pharmacy', baseUrl: 'https://pharmacy.example.test', clientKey: 'ck_pharm_a', clientSecretEnc: encryptField('client-secret-a'), webhookSecretEnc: encryptField('webhook-secret-a'), active: true, labRegistrationId: null, createdAt: T0, updatedAt: T0, ...o });
// the service ONLY receives the provider-owned access: there is deliberately no Marketplace token to inject.
const make = (rows: Row[], opts?: { down?: boolean }) => new PartnerRegistry({} as never, buildAccess(fakeDb(rows, opts) as never, PROVIDER_OWNED_ACCESS_OPS) as never);

describe('F-01 / D10: ownership is PROVIDER', () => {
  it('the registry is a provider-owned delegate with the operations the registry needs, no delete', () => {
    expect(PROVIDER_OWNED_DELEGATES).toContain('partnerRegistration');
    expect([...PROVIDER_OWNED_ACCESS_OPS.partnerRegistration]).toEqual(['count', 'create', 'findFirst', 'findMany', 'findUnique', 'update', 'upsert']);
    expect(ZONE_READ_OWNER.PartnerRegistration).toBe('PROVIDER');
  });
  it('the Marketplace listing is transition-only: a subset of the provider operations, never wider (contract step removes it)', () => {
    for (const op of MARKETPLACE_OWNED_ACCESS_OPS.partnerRegistration) expect(PROVIDER_OWNED_ACCESS_OPS.partnerRegistration as readonly string[]).toContain(op);
  });
});

describe('PartnerRegistry over the provider store only (Business without Marketplace)', () => {
  let rows: Row[];
  beforeEach(() => { rows = [reg({}), reg({ id: 'pr_lab_a', kind: 'LAB', clientKey: 'ck_lab_a', webhookSecretEnc: encryptField('lab-webhook') }), reg({ id: 'pr_off', clientKey: 'ck_off', active: false })]; });

  it('inbound: the registered client key selects the webhook secret and registration', async () => {
    expect(await make(rows).webhookAuth('PHARMACY', 'ck_pharm_a')).toEqual({ secret: 'webhook-secret-a', registrationId: 'pr_pharmacy_a' });
    expect(await make(rows).webhookSecret('LAB', 'ck_lab_a')).toBe('lab-webhook');
  });
  it('inbound: unknown key, wrong kind and inactive registration are refused (401 path = null)', async () => {
    expect(await make(rows).webhookAuth('PHARMACY', 'ck_unknown')).toBeNull();
    expect(await make(rows).webhookAuth('LAB', 'ck_pharm_a')).toBeNull();
    expect(await make(rows).webhookAuth('PHARMACY', 'ck_off')).toBeNull();
  });
  it('inbound: fails closed (throws, never accepts) when the owner store cannot answer', async () => {
    await expect(make(rows, { down: true }).webhookAuth('PHARMACY', 'ck_pharm_a')).rejects.toThrow('provider store unavailable');
  });
  it('outbound conn: a pinned registration resolves from the provider store; a pinned missing one is PARTNER_REGISTRATION_MISSING', async () => {
    const c = await make(rows).conn('PHARMACY', 'pr_pharmacy_a');
    expect(c.clientKey).toBe('ck_pharm_a'); expect(c.clientSecret).toBe('client-secret-a'); expect(c.baseUrl.startsWith('https://pharmacy.example.test')).toBe(true);
    await expect(make(rows).conn('PHARMACY', 'pr_gone')).rejects.toMatchObject({ response: { code: 'PARTNER_REGISTRATION_MISSING' } });
    await expect(make(rows).conn('PHARMACY', 'pr_lab_a')).rejects.toMatchObject({ response: { code: 'PARTNER_REGISTRATION_MISSING' } }); // wrong kind
  });
  it('webhookTarget and activeRegistrations come from the provider store; list masks secrets', async () => {
    expect(await make(rows).webhookTarget('PHARMACY', 'pr_pharmacy_a')).toEqual({ baseUrl: 'https://pharmacy.example.test', clientKey: 'ck_pharm_a', webhookSecret: 'webhook-secret-a', active: true });
    expect(await make(rows).webhookTarget('LAB', 'pr_pharmacy_a')).toBeNull();
    expect((await make(rows).activeRegistrations('PHARMACY')).map((r) => r.id)).toEqual(['pr_pharmacy_a']);
    const listed = await make(rows).list();
    expect(JSON.stringify(listed)).not.toContain('webhook-secret-a'); expect(listed.every((r) => r.clientSecret === '********' && r.webhookSecret === '********')).toBe(true);
  });
  it('writes land in the provider store only (create, then update of a subset keeps unchanged secrets)', async () => {
    const svc = make(rows);
    const created = await svc.upsert('pharmacy', undefined, { name: 'New', baseUrl: 'https://new.example.test/', clientKey: 'ck_new', clientSecret: 'cs', webhookSecret: 'ws' });
    expect(rows.some((r) => r.id === created.id && r.clientKey === 'ck_new')).toBe(true);
    const before = rows.find((r) => r.id === created.id)!.webhookSecretEnc;
    await svc.upsert('pharmacy', created.id, { name: 'Renamed' });
    const after = rows.find((r) => r.id === created.id)!;
    expect(after.name).toBe('Renamed'); expect(after.webhookSecretEnc).toBe(before);
    expect(await svc.webhookAuth('PHARMACY', 'ck_new')).toEqual({ secret: 'ws', registrationId: created.id });
  });
});
