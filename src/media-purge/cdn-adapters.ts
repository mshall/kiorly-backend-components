import { batchPaths, CLOUDFRONT_MAX_PATHS, normalisePurgePaths } from '../platform/adapters/cdn/cdn-purge.port';
import { CdnNotImplementedError, type CdnPurgeAdapter, type InvalidationStatus } from './types';

/**
 * Injected transport for the ONLY two CloudFront actions the purge worker role holds:
 * cloudfront:CreateInvalidationForDistributionTenant and cloudfront:GetInvalidationForDistributionTenant. No AWS SDK is bundled here; the worker wires the SDK call.
 */
export interface CloudFrontTenantSender {
  createInvalidationForDistributionTenant(r: { distributionTenantId: string; paths: string[]; callerReference: string }): Promise<{ id: string }>;
  getInvalidationForDistributionTenant(r: { distributionTenantId: string; invalidationId: string }): Promise<{ status: string }>;
}
const TENANT_ID = /^[A-Za-z0-9_-]{4,64}$/;
const INVALIDATION_ID = /^[A-Za-z0-9_-]{4,64}$/;

export class CloudFrontTenantPurgeAdapter implements CdnPurgeAdapter {
  readonly name = 'cloudfront-tenant' as const;
  constructor(private readonly sender: CloudFrontTenantSender) {}
  async createInvalidation(r: { cdnTenantId: string; paths: string[]; callerReference: string }) {
    if (!TENANT_ID.test(r.cdnTenantId)) throw new Error('invalid distribution tenant id');
    const n = normalisePurgePaths(r.paths);
    if (n.rejected.length) throw new Error('invalid purge path');
    if (!n.paths.length || n.paths.length > CLOUDFRONT_MAX_PATHS) throw new Error('purge path count out of range');
    if (!/^[A-Za-z0-9._:-]{8,128}$/.test(r.callerReference)) throw new Error('invalid caller reference');
    const res = await this.sender.createInvalidationForDistributionTenant({ distributionTenantId: r.cdnTenantId, paths: n.paths, callerReference: r.callerReference });
    if (!INVALIDATION_ID.test(res.id)) throw new Error('invalid invalidation id from CDN');
    return { invalidationId: res.id };
  }
  async getInvalidation(r: { cdnTenantId: string; invalidationId: string }): Promise<InvalidationStatus> {
    if (!TENANT_ID.test(r.cdnTenantId) || !INVALIDATION_ID.test(r.invalidationId)) throw new Error('invalid id');
    const s = (await this.sender.getInvalidationForDistributionTenant({ distributionTenantId: r.cdnTenantId, invalidationId: r.invalidationId })).status;
    return s === 'Completed' ? 'COMPLETED' : s === 'InProgress' ? 'IN_PROGRESS' : 'UNKNOWN';
  }
}

/** Stub for the Huawei Cloud CDN cache refresh API. Every call throws, so a job can never be confirmed through it; the job ends in the dead letter state. */
export class HuaweiCdnPurgeAdapterStub implements CdnPurgeAdapter {
  readonly name = 'huawei-cdn' as const;
  async createInvalidation(): Promise<never> { throw new CdnNotImplementedError('huawei-cdn'); }
  async getInvalidation(): Promise<never> { throw new CdnNotImplementedError('huawei-cdn'); }
}

export { batchPaths };
