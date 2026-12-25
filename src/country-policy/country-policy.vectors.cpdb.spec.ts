/**
 * W518: the conformance vectors of the policy-governance core (workspace `platform/test/conformance/policy-governance-vectors.json`, merge f7266dcc, 22 synthetic scenarios, country codes ZZ and YY,
 * no legal value) replayed through the STORE: every scenario is loaded as raw rows into a private PostgreSQL database and answered by `CountryPolicyService.evaluate` (loadSets -> core.evaluate).
 * What the core proves in memory, this proves survives persistence: event hash chains, `closesAt`, validation records and their revocation, suspension, shadowing and activation windows.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { startHarness } from './country-policy.testkit';
import type { Registry } from './country-policy-core.port';

const FILE = join(__dirname, '../../test-fixtures/country-policy/policy-governance-vectors.json');
const RAW = readFileSync(FILE);
/** The fixture is a verbatim copy of the workspace file at the pinned merge; regenerate it from the core, never edit it by hand. */
const FIXTURE_SHA256 = 'de88aba22dc4a0f2d13013244c4a0fb281035d91e016aa5f5f624973eab20380';
interface VEvent { seq: number; event: string; from: string; to: string; at: string; actorId: string; role: string; reasonCode?: string; parameterKey?: string; closesAt?: string; prevHash: string; hash: string }
interface VRec { id: string; versionId: string; validatorKind: string; validatorRef: string; country: string; keys: string[]; outcome: string; validFrom: string; validUntil?: string; documentRefs: string[]; recordedBy: string; recordedAt: string; revokedAt?: string; revokedBy?: string }
interface VBundle { version: { id: string; setId: string; versionNo: number; country: string; effectiveFrom: string; effectiveTo?: string; reviewDueAt?: string; makerId: string; params: { key: string; value: unknown }[] }; records: VRec[]; events: VEvent[] }
interface VSet { setId: string; domain: string; country: string; legalEntityId?: string; productCode?: string; providerClass?: string; versions: VBundle[] }
interface Scenario { id: string; title: string; context: { operation: string; country: string; asOf: string; legalEntityId?: string; productCode?: string; providerClass?: string }; sets: VSet[]; activations: { operation: string; country: string; legalEntityId?: string; productCode?: string; from: string; to?: string }[]; expect: { decision: string; activation: string; failClosedReason?: string; missing: string[]; values: Record<string, unknown> } }
const J = JSON.parse(RAW.toString('utf8')) as { schema: string; registry: { countries: string[]; parameters: Record<string, { kind: Registry['parameters'][string]['kind'] }>; operations: Record<string, { class: 'GATED' | 'ALWAYS_AVAILABLE' | 'NOT_OFFERED'; keys: string[]; requiresActivation?: boolean }> }; scenarios: Scenario[] };
const registry: Registry = {
  countries: J.registry.countries,
  parameters: Object.fromEntries(Object.entries(J.registry.parameters).map(([k, v]) => [k, { key: k, kind: v.kind }])),
  operations: Object.fromEntries(Object.entries(J.registry.operations).map(([k, v]) => [k, { id: k, class: v.class, keys: v.keys, ...(v.requiresActivation ? { requiresActivation: true } : {}) }])),
};
const DOMAIN = 'TEST';

describe('conformance vectors replayed through the store', () => {
  it('V15 cannot be stored at all with the proposed exclusion constraint in place (it is only evaluated on corrupted data)', async () => {
    const h = await startHarness({ registries: { [DOMAIN]: registry } });
    try {
      const sc = J.scenarios.find((x) => x.id === 'V15')!; const s = sc.sets[0]!;
      await h.pool.query(`INSERT INTO "CountryPolicySet" ("id","domain","countryCode","createdBy","createdAt") VALUES ($1,$2,$3,'fixture','2027-01-01T00:00:00Z')`, [s.setId, DOMAIN, s.country]);
      const ins = (b: VBundle, state: string) => h.pool.query(`INSERT INTO "CountryPolicyVersion" ("id","setId","versionNo","effectiveFrom","effectiveTo","reviewDueAt","contentHash","makerId","createdAt","currentState") VALUES ($1,$2,$3,$4::timestamptz,$5::timestamptz,$6::timestamptz,'fixture','m','2027-01-01T00:00:00Z',$7)`, [b.version.id, s.setId, b.version.versionNo, b.version.effectiveFrom, b.version.effectiveTo ?? null, b.version.reviewDueAt, state]);
      await ins(s.versions[0]!, 'ACTIVE');
      await expect(ins(s.versions[1]!, 'ACTIVE')).rejects.toMatchObject({ code: '23P01' });
    } finally { await h.drop(); }
  });
  it('the fixture is the pinned workspace file, verbatim', () => {
    expect(createHash('sha256').update(RAW).digest('hex')).toBe(FIXTURE_SHA256);
    expect(J.schema).toBe('kiorly.policy-governance.conformance/1'); expect(J.scenarios).toHaveLength(22);
  });
  it.each(J.scenarios.map((s) => [s.id, s.title, s] as const))('%s %s', async (_id, _title, sc) => {
    const h = await startHarness({ registries: { [DOMAIN]: registry } });
    try {
      // V15 is a CORRUPTED state (two operational versions overlap) that the proposed exclusion constraint would refuse to store: drop it here, because the evaluator must still fail closed on bad data.
      await h.pool.query(`ALTER TABLE "CountryPolicyVersion" DROP CONSTRAINT "CountryPolicyVersion_no_overlap"`);
      for (const s of sc.sets) {
        await h.pool.query(`INSERT INTO "CountryPolicySet" ("id","domain","countryCode","legalEntityId","productCode","providerClass","createdBy","createdAt") VALUES ($1,$2,$3,$4,$5,$6,'fixture','2027-01-01T00:00:00Z')`, [s.setId, DOMAIN, s.country, s.legalEntityId ?? null, s.productCode ?? null, s.providerClass ?? null]);
        for (const b of s.versions) {
          const v = b.version;
          await h.pool.query(`INSERT INTO "CountryPolicyVersion" ("id","setId","versionNo","effectiveFrom","effectiveTo","reviewDueAt","contentHash","makerId","createdAt") VALUES ($1,$2,$3,$4::timestamptz,$5::timestamptz,$6::timestamptz,$7,$8,'2027-01-01T00:00:00Z')`,
            [v.id, s.setId, v.versionNo, v.effectiveFrom, v.effectiveTo ?? null, v.reviewDueAt ?? '2027-12-01T00:00:00Z', 'fixture', v.makerId]);
          for (const p of v.params) await h.pool.query(`INSERT INTO "CountryPolicyParameter" ("versionId","key","kind","valueJson") VALUES ($1,$2,$3,$4::jsonb)`, [v.id, p.key, registry.parameters[p.key]!.kind, p.value === null ? null : JSON.stringify(p.value)]);
          for (const r of b.records) {
            await h.pool.query(`INSERT INTO "CountryPolicyValidation" ("id","versionId","keys","validatorKind","validatorRef","country","outcome","validFrom","validUntil","documentRefs","recordedBy","recordedAt") VALUES ($1,$2,$3::text[],$4,$5,$6,$7,$8::timestamptz,$9::timestamptz,$10::text[],$11,$12::timestamptz)`,
              [r.id, r.versionId, r.keys, r.validatorKind, r.validatorRef, r.country, r.outcome, r.validFrom, r.validUntil ?? null, r.documentRefs, r.recordedBy, r.recordedAt]);
            if (r.revokedAt) await h.pool.query(`UPDATE "CountryPolicyValidation" SET "revokedAt" = $2::timestamptz, "revokedBy" = $3 WHERE "id" = $1`, [r.id, r.revokedAt, r.revokedBy ?? 'fixture']);
          }
          for (const e of b.events) await h.pool.query(`INSERT INTO "CountryPolicyEvent" ("versionId","seq","event","fromState","toState","at","actorId","role","reasonCode","parameterKey","prevHash","hash","closesAt") VALUES ($1,$2,$3,$4,$5,$6::timestamptz,$7,$8,$9,$10,$11,$12,$13::timestamptz)`,
            [v.id, e.seq, e.event, e.from, e.to, e.at, e.actorId, e.role, e.reasonCode ?? null, e.parameterKey ?? null, e.prevHash, e.hash, e.closesAt ?? null]);
          const last = b.events[b.events.length - 1]; if (last) await h.pool.query(`UPDATE "CountryPolicyVersion" SET "currentState" = $2 WHERE "id" = $1`, [v.id, last.to]);
        }
      }
      for (const a of sc.activations) await h.pool.query(`INSERT INTO "CountryPolicyActivation" ("id","domain","operation","country","legalEntityId","productCode","effectiveFrom","effectiveTo","requestedBy","approvedBy","ticketNo","createdAt") VALUES (gen_random_uuid()::text,$1,$2,$3,$4,$5,$6::timestamptz,$7::timestamptz,'fixture','fixture2','T-1','2027-01-01T00:00:00Z')`,
        [DOMAIN, a.operation, a.country, a.legalEntityId ?? null, a.productCode ?? null, a.from, a.to ?? null]);
      const out = await h.svc.evaluate(DOMAIN, sc.context);
      expect(out.reasonCodes).not.toContain('STORE_UNAVAILABLE');
      expect({ decision: out.decision, activation: out.activation, failClosedReason: out.failClosedReason, missing: [...out.missing].sort(), values: Object.fromEntries(Object.entries(out.values).map(([k, v]) => [k, v.value])) })
        .toEqual({ decision: sc.expect.decision, activation: sc.expect.activation, failClosedReason: sc.expect.failClosedReason, missing: [...sc.expect.missing].sort(), values: sc.expect.values });
    } finally { await h.drop(); }
  });
});
