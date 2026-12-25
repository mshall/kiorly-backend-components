/** Test helpers for the real-PostgreSQL suites: a private database per suite, the proposed migration applied, a controllable clock, actors and a small generic registry. */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Pool } from 'pg';
import { loadPolicyCore, type Registry } from './country-policy-core.port';
import { pgDb, type SqlDb } from './country-policy-db';
import { CountryPolicyService } from './country-policy.service';
import { roleAuthorizer, type PolicyActor } from './country-policy-types';

export const ADMIN_URL = process.env.CP_TEST_ADMIN_URL ?? 'postgresql://postgres:postgres@127.0.0.1:54501/postgres';
export const UP_SQL = readFileSync(join(__dirname, 'sql/20271231600000_country_policy_store.up.sql'), 'utf8');
export const DOWN_SQL = readFileSync(join(__dirname, 'sql/20271231600000_country_policy_store.down.sql'), 'utf8');

export interface Harness { db: SqlDb; pool: Pool; svc: CountryPolicyService; clock: { now: Date; set(iso: string): void; add(ms: number): void }; drop(): Promise<void>; url: string }

export const ROLE_TABLE = {
  'policy.read': ['reader', 'author', 'recorder', 'approver', 'approver2', 'suspender', 'sys'],
  'policy.propose': ['author', 'author2'], 'parameter.validate': ['recorder', 'recorder2'], 'policy.approve': ['approver', 'approver2'], 'policy.schedule': ['approver', 'approver2'],
  'policy.withdraw': ['approver', 'approver2'], 'policy.resume': ['approver', 'approver2'], 'policy.suspend': ['suspender', 'approver'], 'policy.rollback': ['author'],
  'parameter.suspend': ['suspender'], 'parameter.resume': ['approver', 'approver2'], 'operation.activate': ['approver', 'approver2'], 'operation.suspend': ['suspender'], 'operation.resume': ['approver', 'approver2'], 'policy.sweep': ['sys'],
} as const;

export const actor = (id: string, role: string, extra: Partial<PolicyActor> = {}): PolicyActor => ({ id, kind: 'HUMAN', role, mfaFresh: true, ...extra });
export const A = {
  author: actor('u-author', 'author'), author2: actor('u-author2', 'author2'), recorder: actor('u-counsel', 'recorder'), recorder2: actor('u-counsel2', 'recorder2'),
  approver: actor('u-approver', 'approver'), approver2: actor('u-approver2', 'approver2'), suspender: actor('u-suspender', 'suspender'), reader: actor('u-reader', 'reader'),
  sys: { id: 'system', kind: 'SYSTEM', role: 'sys' } as PolicyActor,
};

export const GENERIC_REGISTRY: Registry = {
  countries: ['EG', 'SA', 'AE'],
  parameters: {
    'x.legal': { key: 'x.legal', kind: 'LEGAL', validate: (v) => typeof v === 'object' && v !== null && Number.isInteger((v as { days?: unknown }).days) && (v as { days: number }).days > 0 },
    'x.legal2': { key: 'x.legal2', kind: 'LEGAL' },
    'x.acct': { key: 'x.acct', kind: 'ACCOUNTING' },
    'x.struct': { key: 'x.struct', kind: 'STRUCTURAL' },
  },
  operations: {
    OP_LEGAL: { id: 'OP_LEGAL', class: 'GATED', keys: ['x.legal'], requiresActivation: true },
    OP_NOACT: { id: 'OP_NOACT', class: 'GATED', keys: ['x.legal'] },
    OP_OTHER: { id: 'OP_OTHER', class: 'GATED', keys: ['x.legal2'] },
    OP_ACCT: { id: 'OP_ACCT', class: 'GATED', keys: ['x.acct'] },
    OP_FREE: { id: 'OP_FREE', class: 'ALWAYS_AVAILABLE', keys: [] },
    OP_NEVER: { id: 'OP_NEVER', class: 'NOT_OFFERED', keys: [] },
  },
};

export async function startHarness(opts: { registries?: Record<string, Registry>; start?: string; allowTestEvidence?: boolean } = {}): Promise<Harness> {
  const name = `cp_${process.pid}_${Math.random().toString(36).slice(2, 8)}`;
  const admin = new Pool({ connectionString: ADMIN_URL, max: 1 });
  await admin.query(`CREATE DATABASE ${name}`); await admin.end();
  const url = ADMIN_URL.replace(/\/[^/]*$/, `/${name}`);
  const pool = new Pool({ connectionString: url, max: 8 });
  await pool.query(UP_SQL);
  const clock = { now: new Date(opts.start ?? '2027-01-01T00:00:00.000Z'), set(iso: string) { this.now = new Date(iso); }, add(ms: number) { this.now = new Date(this.now.getTime() + ms); } };
  const db = pgDb(pool);
  const svc = new CountryPolicyService({ db, core: loadPolicyCore(), registries: opts.registries ?? { GEN: GENERIC_REGISTRY }, authorizer: roleAuthorizer(ROLE_TABLE as never), clock: () => clock.now, allowTestEvidence: opts.allowTestEvidence });
  return { db, pool, svc, clock, url, drop: async () => { await pool.end(); const a = new Pool({ connectionString: ADMIN_URL, max: 1 }); await a.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`); await a.end(); } };
}

export const DAY = 86_400_000;
export const iso = (t: number): string => new Date(t).toISOString();
