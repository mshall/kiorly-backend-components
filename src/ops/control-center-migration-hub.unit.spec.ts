import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { AddressInfo } from 'node:net';
import {
  jobBelongsToOrg,
  migrationViewFromJobs,
  migrationViewUnavailable,
  parseMigrationJobCreate,
  projectMigrationJob,
} from './control-center-migration-hub';
import { MigrationHubClient, readMigrationHubCredential } from './control-center-migration-hub.client';

const job = {
  id: 'mhjob_syn_1',
  projectId: 'prov_org_live',
  stage: 'RECONCILIATION',
  residencyCell: 'eu-central-1',
  executionPlanFp: 'secret-plan',
  version: 3,
  tenantId: 'prov_org_live',
  createdBy: 'cc-migration',
  createdAt: '2026-12-18T08:00:00.000Z',
  updatedAt: '2026-12-18T09:00:00.000Z',
  clinicalExtract: [{ mrn: 'nope' }],
};

describe('R11-20 Migration Hub projection', () => {
  it('drops clinical and execution fields and keeps the hub stage', () => {
    const projected = projectMigrationJob(job);
    expect(projected).toEqual({
      id: 'mhjob_syn_1',
      projectId: 'prov_org_live',
      stage: 'RECONCILIATION',
      residencyCell: 'eu-central-1',
      version: 3,
      tenantId: 'prov_org_live',
      createdBy: 'cc-migration',
      createdAt: '2026-12-18T08:00:00.000Z',
      updatedAt: '2026-12-18T09:00:00.000Z',
    });
    expect(JSON.stringify(projected)).not.toContain('mrn');
    expect(JSON.stringify(projected)).not.toContain('secret-plan');
  });

  it('does not treat an unreachable hub as not started', () => {
    const view = migrationViewUnavailable('HUB_NOT_CONFIGURED');
    expect(view.migrationStatus).toBe('UNKNOWN');
    expect(view.readiness).toBe('UNKNOWN');
    expect(view.jobs).toEqual([]);
  });

  it('marks an answered empty hub list as not started, and a foreign job is out of scope', () => {
    expect(migrationViewFromJobs([]).migrationStatus).toBe('NOT_STARTED');
    const projected = projectMigrationJob(job)!;
    expect(jobBelongsToOrg(projected, { orgRef: 'prov_org_live', canonicalOrgId: null })).toBe(true);
    expect(jobBelongsToOrg(projected, { orgRef: 'other_org', canonicalOrgId: null })).toBe(false);
    expect(migrationViewFromJobs([projected]).readiness).toBe('IN_PROGRESS');
  });

  it('refuses a non-Egypt residency cell and a project outside the organisation', () => {
    const org = { orgRef: 'prov_org_live', canonicalOrgId: null, market: 'EG' };
    expect(() => parseMigrationJobCreate({ idempotencyKey: 'short' }, org)).toThrow('IDEMPOTENCY_KEY_REQUIRED');
    expect(() => parseMigrationJobCreate({ idempotencyKey: 'idem-key-01', projectId: 'someone-else' }, org)).toThrow('PROJECT_SCOPE');
    expect(() => parseMigrationJobCreate({ idempotencyKey: 'idem-key-01', residencyCell: 'me-central-1' }, org)).toThrow('RESIDENCY_NOT_APPROVED');
    expect(parseMigrationJobCreate({ idempotencyKey: 'idem-key-01' }, org)).toEqual({
      projectId: 'prov_org_live',
      residencyCell: 'eu-central-1',
      idempotencyKey: 'idem-key-01',
    });
  });

  it('rejects a public http hub URL and accepts loopback only for tests', () => {
    expect(readMigrationHubCredential({
      KX_MIGRATION_HUB_BASE_URL: 'http://migration.example',
      KX_MIGRATION_HUB_SERVICE_TOKEN: 'mh.fixture-token-value',
    })).toBeNull();
    expect(readMigrationHubCredential({
      KX_MIGRATION_HUB_BASE_URL: 'http://127.0.0.1:3040',
      KX_MIGRATION_HUB_SERVICE_TOKEN: 'mh.fixture-token-value',
    })).toEqual({ baseUrl: 'http://127.0.0.1:3040', token: 'mh.fixture-token-value' });
  });

  it('lists jobs from a loopback hub and fails closed when the hub is down', async () => {
    const server = createServer((req: IncomingMessage, res: ServerResponse) => {
      if (req.headers.authorization !== 'Bearer mh.fixture-token-value') {
        res.writeHead(401, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'missing_token' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jobs: [job], phi: false }));
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as AddressInfo).port;
    const client = new MigrationHubClient();
    client.env = {
      KX_MIGRATION_HUB_BASE_URL: `http://127.0.0.1:${port}`,
      KX_MIGRATION_HUB_SERVICE_TOKEN: 'mh.fixture-token-value',
    };
    const listed = await client.listJobs();
    expect(listed.ok).toBe(true);
    if (listed.ok) expect(listed.data[0]?.stage).toBe('RECONCILIATION');
    await new Promise<void>((resolve, reject) => server.close((err) => (err ? reject(err) : resolve())));
    const down = await client.listJobs();
    expect(down).toEqual({ ok: false, reasonCode: 'HUB_UNREACHABLE' });
  });
});
