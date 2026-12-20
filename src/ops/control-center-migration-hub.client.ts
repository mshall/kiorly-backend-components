/**
 * R11-20 signed-out HTTP client for the independent Migration Hub.
 * Credentials are environment references only. Missing URL or token ⇒ UNAVAILABLE.
 * The hub's current authz is a fixture bearer (`mh.*`); live IdP remains external.
 * This client never logs the token and never calls the hub with an operator session.
 */
import { Injectable } from '@nestjs/common';
import { projectMigrationJob, type MigrationHubJobProjection } from './control-center-migration-hub';

export const MIGRATION_HUB_BASE_URL_ENV = 'KX_MIGRATION_HUB_BASE_URL';
export const MIGRATION_HUB_TOKEN_ENV = 'KX_MIGRATION_HUB_SERVICE_TOKEN';

export type MigrationHubCredential = { baseUrl: string; token: string };

export type MigrationHubCall<T> =
  | { ok: true; data: T }
  | { ok: false; reasonCode: string; status?: number };

export function readMigrationHubCredential(env: NodeJS.ProcessEnv = process.env): MigrationHubCredential | null {
  const baseUrl = (env[MIGRATION_HUB_BASE_URL_ENV] ?? '').trim().replace(/\/$/, '');
  const token = (env[MIGRATION_HUB_TOKEN_ENV] ?? '').trim();
  if (!baseUrl || token.length < 16) return null;
  if (!/^https:\/\//i.test(baseUrl) && !/^http:\/\/(127\.0\.0\.1|localhost)(:\d+)?(\/|$)/i.test(baseUrl)) return null;
  return { baseUrl, token };
}

function authHeader(token: string): string {
  return token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}`;
}

@Injectable()
export class MigrationHubClient {
  /** Tests may replace this. Production reads process.env. */
  env: NodeJS.ProcessEnv = process.env;

  credential(): MigrationHubCredential | null {
    return readMigrationHubCredential(this.env);
  }

  async listJobs(): Promise<MigrationHubCall<MigrationHubJobProjection[]>> {
    const res = await this.request('GET', '/api/v1/migration/jobs');
    if (!res.ok) return res;
    const jobsRaw = res.data && typeof res.data === 'object' ? (res.data as { jobs?: unknown }).jobs : null;
    if (!Array.isArray(jobsRaw)) return { ok: false, reasonCode: 'HUB_SCHEMA' };
    const jobs: MigrationHubJobProjection[] = [];
    for (const row of jobsRaw) {
      const job = projectMigrationJob(row);
      if (!job) return { ok: false, reasonCode: 'HUB_SCHEMA' };
      jobs.push(job);
    }
    return { ok: true, data: jobs };
  }

  async getJob(jobId: string): Promise<MigrationHubCall<MigrationHubJobProjection>> {
    const res = await this.request('GET', `/api/v1/migration/jobs/${encodeURIComponent(jobId)}`);
    if (!res.ok) return res;
    const raw = res.data && typeof res.data === 'object' ? (res.data as { job?: unknown }).job : null;
    const job = projectMigrationJob(raw);
    if (!job) return { ok: false, reasonCode: 'HUB_SCHEMA' };
    return { ok: true, data: job };
  }

  async createJob(input: {
    id: string;
    projectId: string;
    residencyCell: string;
    tenantId: string;
  }): Promise<MigrationHubCall<MigrationHubJobProjection>> {
    const res = await this.request('POST', '/api/v1/migration/jobs', {
      id: input.id,
      projectId: input.projectId,
      residencyCell: input.residencyCell,
      requestedTenantId: input.tenantId,
    });
    if (!res.ok) return res;
    const raw = res.data && typeof res.data === 'object' ? (res.data as { job?: unknown }).job : null;
    const job = projectMigrationJob(raw);
    if (!job) return { ok: false, reasonCode: 'HUB_SCHEMA' };
    return { ok: true, data: job };
  }

  private async request(
    method: 'GET' | 'POST',
    path: string,
    body?: Record<string, unknown>,
  ): Promise<MigrationHubCall<unknown>> {
    const cred = this.credential();
    if (!cred) return { ok: false, reasonCode: 'HUB_NOT_CONFIGURED' };
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 4000);
    try {
      const res = await fetch(`${cred.baseUrl}${path}`, {
        method,
        headers: {
          authorization: authHeader(cred.token),
          accept: 'application/json',
          ...(body ? { 'content-type': 'application/json' } : {}),
        },
        body: body ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const text = await res.text();
      let parsed: unknown = null;
      if (text) {
        try { parsed = JSON.parse(text); } catch { return { ok: false, reasonCode: 'HUB_SCHEMA', status: res.status }; }
      }
      if (res.status === 401 || res.status === 403) return { ok: false, reasonCode: 'HUB_AUTH', status: res.status };
      if (res.status === 404) return { ok: false, reasonCode: 'HUB_NOT_FOUND', status: 404 };
      if (res.status === 409) {
        const code = parsed && typeof parsed === 'object' && typeof (parsed as { error?: unknown }).error === 'string'
          ? String((parsed as { error: string }).error)
          : 'HUB_CONFLICT';
        return { ok: false, reasonCode: code, status: 409 };
      }
      if (!res.ok) return { ok: false, reasonCode: 'HUB_HTTP', status: res.status };
      return { ok: true, data: parsed };
    } catch {
      return { ok: false, reasonCode: 'HUB_UNREACHABLE' };
    } finally {
      clearTimeout(timer);
    }
  }
}
