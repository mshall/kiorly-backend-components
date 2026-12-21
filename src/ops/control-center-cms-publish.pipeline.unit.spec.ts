import { describe, expect, it } from '@jest/globals';
import { cmsPublishIdempotencyKey, cmsPurgePathsForDocument, nextPipelineStatus } from './control-center-cms-publish.pipeline';

describe('CMS publish pipeline (CLOSE-024)', () => {
  it('builds stable idempotency keys', () => {
    expect(cmsPublishIdempotencyKey('cmsd_1', 3)).toBe('cmsd_1:v3');
  });

  it('advances pipeline statuses', () => {
    expect(nextPipelineStatus('QUEUED')).toBe('PUBLISHING');
    expect(nextPipelineStatus('CACHE_PURGED')).toBe('VERIFIED');
    expect(nextPipelineStatus('VERIFIED')).toBeNull();
  });

  it('includes SPA and public API purge paths for legal pages', () => {
    const paths = cmsPurgePathsForDocument({ surface: 'shared', type: 'LEGAL', market: 'EG', slug: 'privacy' });
    expect(paths.some((p) => p.includes('/public/cms/'))).toBe(true);
    expect(paths).toContain('/privacy');
  });
});