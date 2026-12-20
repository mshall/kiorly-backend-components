import {
  cmsDamCdnCapability,
  damPublicBytesCacheControl,
  damPublicDeliveryEligible,
  damPublicImageSrcAllowed,
  damPublicPurgePaths,
  damResolvePublicDeliveryUrl,
  DAM_PUBLIC_BYTES_CACHE_CONTROL,
  DAM_PUBLIC_DENY_CACHE_CONTROL,
} from './control-center-cms-dam-delivery';
import { createCdnPurgePort } from '../platform/adapters/cdn/cdn-purge.port';

describe('R11-12 CMS DAM public delivery rules', () => {
  it('CLEAN ACTIVE marketing assets resolve a version-aware public URL', () => {
    expect(damPublicDeliveryEligible({ scanStatus: 'CLEAN', status: 'ACTIVE' })).toBe(true);
    expect(damResolvePublicDeliveryUrl({
      scanStatus: 'CLEAN',
      status: 'ACTIVE',
      assetId: 'cmsa_hero',
      version: 3,
      publicBaseUrl: 'https://cdn.example',
    })).toBe('https://cdn.example/api/v1/public/cms-dam/cmsa_hero/v/3');
  });

  it('QUARANTINED / INFECTED / SCAN_FAILED / REJECTED / archived / clinical never mint a URL', () => {
    for (const scanStatus of ['UPLOADED', 'QUARANTINED', 'SCANNING', 'INFECTED', 'SCAN_FAILED', 'REJECTED']) {
      expect(damResolvePublicDeliveryUrl({
        scanStatus, status: 'QUARANTINED', assetId: 'cmsa_x', version: 1, publicBaseUrl: 'https://cdn.example',
      })).toBeNull();
    }
    expect(damResolvePublicDeliveryUrl({
      scanStatus: 'CLEAN', status: 'ARCHIVED', assetId: 'cmsa_x', version: 1, publicBaseUrl: 'https://cdn.example',
    })).toBeNull();
    expect(damResolvePublicDeliveryUrl({
      scanStatus: 'CLEAN', status: 'ACTIVE', assetId: 'cmsa_x', version: 1, clinicalAttachment: true,
    })).toBeNull();
  });

  it('cache-control is immutable for eligible bytes and no-store otherwise', () => {
    expect(damPublicBytesCacheControl(true)).toBe(DAM_PUBLIC_BYTES_CACHE_CONTROL);
    expect(damPublicBytesCacheControl(false)).toBe(DAM_PUBLIC_DENY_CACHE_CONTROL);
  });

  it('purge paths are version-aware and real CDN without distribution id fails closed', async () => {
    expect(damPublicPurgePaths('cmsa_1', [1, 2])).toEqual(expect.arrayContaining([
      '/api/v1/public/cms-dam/cmsa_1',
      '/api/v1/public/cms-dam/cmsa_1/v/1',
      '/api/v1/public/cms-dam/cmsa_1/v/2',
    ]));
    const port = createCdnPurgePort('real', { distributionId: null });
    const r = await port.purge(damPublicPurgePaths('cmsa_1', [1]));
    expect(r.status).toBe('NOT_CONFIGURED');
    const prevMode = process.env.SITE_CDN_PURGE_MODE;
    const prevId = process.env.SITE_CDN_DISTRIBUTION_ID;
    process.env.SITE_CDN_PURGE_MODE = 'real';
    delete process.env.SITE_CDN_DISTRIBUTION_ID;
    expect(cmsDamCdnCapability().failClosed).toBe(true);
    if (prevMode === undefined) delete process.env.SITE_CDN_PURGE_MODE; else process.env.SITE_CDN_PURGE_MODE = prevMode;
    if (prevId === undefined) delete process.env.SITE_CDN_DISTRIBUTION_ID; else process.env.SITE_CDN_DISTRIBUTION_ID = prevId;
  });

  it('only DAM public versioned paths are allowed as image src', () => {
    expect(damPublicImageSrcAllowed('/api/v1/public/cms-dam/cmsa_1/v/2')).toBe(true);
    expect(damPublicImageSrcAllowed('https://cdn.example/api/v1/public/cms-dam/cmsa_1/v/2')).toBe(true);
    expect(damPublicImageSrcAllowed('javascript:alert(1)')).toBe(false);
    expect(damPublicImageSrcAllowed('/vault/clinical/x')).toBe(false);
  });
});
