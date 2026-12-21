/**
 * Durable CMS publish pipeline states (CLOSE-024). Staging in Postgres; execution is multi-step beyond a single PUBLISHED row.
 */
export const CMS_PUBLISH_RUN_STATUSES = [
  'QUEUED',
  'PUBLISHING',
  'STAGED',
  'CACHE_PURGED',
  'VERIFIED',
  'FAILED',
] as const;
export type CmsPublishRunStatus = (typeof CMS_PUBLISH_RUN_STATUSES)[number];

export function cmsPublishIdempotencyKey(documentId: string, version: number): string {
  return `${documentId}:v${version}`;
}

/** CDN paths to invalidate after a legal/help/marketing page publish (Test + production host uses the same path shape). */
export function cmsPurgePathsForDocument(input: {
  surface: string;
  type: string;
  market: string;
  slug: string;
}): string[] {
  const type = input.type.toLowerCase();
  const market = input.market.toUpperCase();
  const slug = input.slug.toLowerCase();
  const base = `/${type}/${market}/${slug}`;
  const paths = [`/api/v1/public/cms/${input.surface.toLowerCase()}/${type}/${market}/${slug}`];
  if (type === 'legal' || type === 'help') {
    paths.push(`/en/eg/${slug}`, `/ar/eg/${slug}`, `/${slug}`);
  }
  paths.push(base);
  return [...new Set(paths)];
}

export function nextPipelineStatus(current: CmsPublishRunStatus): CmsPublishRunStatus | null {
  const order: CmsPublishRunStatus[] = ['QUEUED', 'PUBLISHING', 'STAGED', 'CACHE_PURGED', 'VERIFIED'];
  const i = order.indexOf(current);
  return i >= 0 && i < order.length - 1 ? order[i + 1]! : null;
}