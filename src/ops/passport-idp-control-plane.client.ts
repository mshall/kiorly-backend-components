/**
 * CLOSE-009: Marketplace → Passport IdP control plane (`/api/v1/idp/*`).
 * Operator bearer is forwarded (actor derived in Passport); optional S2S attestation when configured.
 */
import { Injectable } from '@nestjs/common';
import { cfg } from '../common/config';
import { unavailable } from '../common/errors';
import { resolveSecretRef } from './secret-ref';

export const IDP_SERVICE_KEY_HEADER = 'x-kiorly-idp-service';
export const IDP_SERVICE_SECRET_HEADER = 'x-kiorly-idp-service-key';

export class PassportIdpControlPlaneError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly detail?: Record<string, unknown>,
  ) {
    super(message);
    this.name = 'PassportIdpControlPlaneError';
  }
}

export type PassportIdpConfigRow = {
  id: string;
  provider: string;
  revision: number;
  state: string;
  configDigest: string;
  makerSub: string | null;
  checkerSub: string | null;
  updatedAt: string;
};

type FetchImpl = typeof fetch;

@Injectable()
export class PassportIdpControlPlaneClient {
  /** Nest must not treat fetch as a constructor DI token (design:paramtypes → undefined). */
  private fetchImpl: FetchImpl = fetch;
  private lifecycleCache = new Map<string, { at: number; configs: PassportIdpConfigRow[] }>();
  private static readonly CACHE_TTL_MS = 30_000;
  private static readonly CACHE_MAX = 32;

  constructor() {}

  /** Test seam — keep constructor empty so Nest can construct the provider. */
  withFetch(fetchImpl: FetchImpl): this {
    this.fetchImpl = fetchImpl;
    return this;
  }

  invalidateLifecycleCache(cacheKey?: string): void {
    if (cacheKey) this.lifecycleCache.delete(cacheKey);
    else this.lifecycleCache.clear();
  }

  async listConfigs(operatorBearer: string, cacheKey = operatorBearer.slice(0, 24)): Promise<PassportIdpConfigRow[]> {
    const hit = this.lifecycleCache.get(cacheKey);
    if (hit && Date.now() - hit.at < PassportIdpControlPlaneClient.CACHE_TTL_MS) return hit.configs;
    const body = await this.request<{ configs?: PassportIdpConfigRow[] }>(operatorBearer, 'GET', '/configs');
    const configs = Array.isArray(body.configs) ? body.configs : [];
    if (this.lifecycleCache.size >= PassportIdpControlPlaneClient.CACHE_MAX) {
      const oldest = [...this.lifecycleCache.entries()].sort((a, b) => a[1].at - b[1].at)[0];
      if (oldest) this.lifecycleCache.delete(oldest[0]);
    }
    this.lifecycleCache.set(cacheKey, { at: Date.now(), configs });
    return configs;
  }

  async health(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/health');
  }

  async summary(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/summary');
  }

  async capabilities(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/capabilities');
  }

  async modes(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/modes');
  }

  async listApprovals(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/approvals');
  }

  async auditRecent(operatorBearer: string): Promise<unknown> {
    return this.request(operatorBearer, 'GET', '/audit');
  }

  /** FINAL-GAP-07 / IDP-10: non-secret administrative recovery config from Passport. */
  async recoveryConfig(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/recovery/config');
  }

  async validateConfig(operatorBearer: string, configId: string): Promise<Record<string, unknown>> {
    this.invalidateLifecycleCache();
    return this.request(operatorBearer, 'POST', `/configs/${encodeURIComponent(configId)}/validate`, {});
  }

  async connectivity(operatorBearer: string, configId: string): Promise<Record<string, unknown>> {
    this.invalidateLifecycleCache();
    return this.request(operatorBearer, 'POST', `/configs/${encodeURIComponent(configId)}/connectivity`, {});
  }

  async requestApproval(
    operatorBearer: string,
    body: { kind: string; subjectRef: string; payload: unknown },
  ): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', '/approvals', body);
  }

  async approve(operatorBearer: string, approvalId: string, payloadDigest: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', `/approvals/${encodeURIComponent(approvalId)}/approve`, {
      payloadDigest,
    });
  }

  async activateConfig(operatorBearer: string, configId: string, approvalId: string): Promise<Record<string, unknown>> {
    this.invalidateLifecycleCache();
    return this.request(operatorBearer, 'POST', `/configs/${encodeURIComponent(configId)}/activate`, { approvalId });
  }

  /** FINAL-GAP-09 — Passport remains SoR for provider management + migration jobs. */
  async providerManagement(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/provider-management');
  }

  async migrationReadiness(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/migration/readiness');
  }

  async listMigrationJobs(operatorBearer: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', '/migration/jobs');
  }

  async getMigrationJob(operatorBearer: string, jobId: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', `/migration/jobs/${encodeURIComponent(jobId)}`);
  }

  async createSyntheticCohort(operatorBearer: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', '/cohorts/synthetic', body);
  }

  async createMigrationJob(operatorBearer: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', '/migration/jobs', body);
  }

  async migrationPreview(operatorBearer: string, jobId: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', `/migration/jobs/${encodeURIComponent(jobId)}/preview`, {});
  }

  async migrationExecute(operatorBearer: string, jobId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', `/migration/jobs/${encodeURIComponent(jobId)}/execute`, body);
  }

  async migrationResume(operatorBearer: string, jobId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', `/migration/jobs/${encodeURIComponent(jobId)}/resume`, body);
  }

  async migrationRetry(operatorBearer: string, jobId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', `/migration/jobs/${encodeURIComponent(jobId)}/retry`, body);
  }

  async migrationReconcile(operatorBearer: string, jobId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', `/migration/jobs/${encodeURIComponent(jobId)}/reconcile`, body);
  }

  async migrationRollback(operatorBearer: string, jobId: string, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'POST', `/migration/jobs/${encodeURIComponent(jobId)}/rollback`, body);
  }

  async migrationHistory(operatorBearer: string, jobId: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', `/migration/jobs/${encodeURIComponent(jobId)}/history`);
  }

  async migrationEvidence(operatorBearer: string, jobId: string): Promise<Record<string, unknown>> {
    return this.request(operatorBearer, 'GET', `/migration/jobs/${encodeURIComponent(jobId)}/evidence`);
  }

  private attestationHeaders(): Record<string, string> {
    const c = cfg();
    const secret = resolveSecretRef(c.passportIdpServiceKeyRef);
    if (!secret) return {};
    return {
      [IDP_SERVICE_KEY_HEADER]: c.passportIdpServiceName,
      [IDP_SERVICE_SECRET_HEADER]: secret,
    };
  }

  private async request<T>(
    operatorBearer: string,
    method: 'GET' | 'POST' | 'PATCH',
    pathSuffix: string,
    jsonBody?: unknown,
  ): Promise<T> {
    const base = cfg().passportIdpApiBase.replace(/\/+$/, '');
    const url = `${base}${pathSuffix}`;
    const headers: Record<string, string> = {
      authorization: `Bearer ${operatorBearer}`,
      accept: 'application/json',
      ...this.attestationHeaders(),
    };
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: jsonBody !== undefined ? { ...headers, 'content-type': 'application/json' } : headers,
        body: jsonBody !== undefined ? JSON.stringify(jsonBody) : undefined,
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw unavailable('PASSPORT_IDP_UNREACHABLE', 'Passport IdP control plane is unreachable', {
        base,
      });
    }
    const text = await res.text();
    let parsed: Record<string, unknown> = {};
    if (text) {
      try {
        parsed = JSON.parse(text) as Record<string, unknown>;
      } catch {
        parsed = { raw: text.slice(0, 200) };
      }
    }
    if (!res.ok) {
      const err = String(parsed.error ?? parsed.code ?? `HTTP_${res.status}`);
      throw new PassportIdpControlPlaneError(res.status, err, `Passport IdP control plane refused ${method} ${pathSuffix}`, parsed);
    }
    return parsed as T;
  }
}