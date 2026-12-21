/**
 * R11-04 — Signed Marketplace → Passport Activity API client.
 *
 * HMAC scheme matches Passport `/api/v1/internal/activity/*` (timestamp + nonce + path + body hash).
 * Fail closed: transport/auth errors throw; callers map to UNAVAILABLE (never invent timestamps).
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { cfg } from '../common/config';
import { resolveSecretRef } from './secret-ref';

export const ACTIVITY_SERVICE_HEADER = 'x-kiorly-service';
export const ACTIVITY_TIMESTAMP_HEADER = 'x-kiorly-timestamp';
export const ACTIVITY_NONCE_HEADER = 'x-kiorly-nonce';
export const ACTIVITY_SIGNATURE_HEADER = 'x-kiorly-signature';

import type { PassportActivityBatchResponse } from './passport-activity-signal';
export type { PassportActivityBatchResponse };

export class PassportActivityClientError extends Error {
  constructor(
    readonly code: string,
    message: string,
    readonly status?: number,
  ) {
    super(message);
    this.name = 'PassportActivityClientError';
  }
}

type FetchImpl = typeof fetch;

@Injectable()
export class PassportActivityClient {
  private fetchImpl: FetchImpl = fetch;

  withFetch(fetchImpl: FetchImpl): this {
    this.fetchImpl = fetchImpl;
    return this;
  }

  configured(env: NodeJS.ProcessEnv = process.env): boolean {
    const c = cfg();
    const secret = resolveSecretRef(c.passportActivityServiceKeyRef, env);
    return !!(c.passportActivityApiBase && c.passportActivityServiceName && secret);
  }

  async batchOrgSignals(input: {
    orgRefs: string[];
    productKey?: string | null;
    liveCutover?: boolean;
  }): Promise<PassportActivityBatchResponse> {
    return this.request<PassportActivityBatchResponse>('POST', '/orgs/batch', {
      orgRefs: input.orgRefs,
      productKey: input.productKey ?? null,
      liveCutover: input.liveCutover === true,
    });
  }

  private sign(method: string, path: string, body: string, env: NodeJS.ProcessEnv = process.env) {
    const c = cfg();
    const secret = resolveSecretRef(c.passportActivityServiceKeyRef, env);
    if (!secret) throw new PassportActivityClientError('NOT_CONFIGURED', 'Passport activity service key not configured');
    const timestamp = String(Date.now());
    const nonce = randomBytes(16).toString('base64url');
    const bodyHash = createHash('sha256').update(body).digest('hex');
    const canonical = [timestamp, nonce, method.toUpperCase(), path, bodyHash].join('\n');
    const signature = createHmac('sha256', secret).update(canonical).digest('base64url');
    return {
      headers: {
        [ACTIVITY_SERVICE_HEADER]: c.passportActivityServiceName,
        [ACTIVITY_TIMESTAMP_HEADER]: timestamp,
        [ACTIVITY_NONCE_HEADER]: nonce,
        [ACTIVITY_SIGNATURE_HEADER]: signature,
        accept: 'application/json',
        'content-type': 'application/json',
      } as Record<string, string>,
    };
  }

  private async request<T>(method: 'GET' | 'POST', pathSuffix: string, jsonBody?: unknown): Promise<T> {
    const base = cfg().passportActivityApiBase.replace(/\/+$/, '').replace(/\/api\/v1\/internal\/activity$/i, '');
    const path = `/api/v1/internal/activity${pathSuffix}`;
    const url = `${base}${path}`;
    const body = jsonBody === undefined ? '' : JSON.stringify(jsonBody);
    const { headers } = this.sign(method, path, body);
    let res: Response;
    try {
      res = await this.fetchImpl(url, {
        method,
        headers,
        body: method === 'GET' ? undefined : body,
        signal: AbortSignal.timeout(12_000),
      });
    } catch {
      throw new PassportActivityClientError('UNREACHABLE', 'Passport Activity API is unreachable');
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
      throw new PassportActivityClientError(
        String(parsed.error ?? `HTTP_${res.status}`),
        `Passport Activity API refused ${method} ${pathSuffix}`,
        res.status,
      );
    }
    return parsed as T;
  }
}
