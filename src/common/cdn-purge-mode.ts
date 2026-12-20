/** mock = record the paths a CDN purge would invalidate (default); real = NEEDS_HUMAN, not implemented. SITE_CDN_PURGE_MODE. */
export const cdnPurgeMode = (): 'mock' | 'real' => (process.env.SITE_CDN_PURGE_MODE === 'real' ? 'real' : 'mock');
/** SITE_ENVIRONMENT decides indexing and the CMS staging rule: only an explicit `production` is production; anything else is development. */
export type SiteEnvironment = 'production' | 'staging' | 'development';
export const siteEnvironment = (): SiteEnvironment => (['production', 'staging', 'development'].includes(process.env.SITE_ENVIRONMENT ?? '') ? (process.env.SITE_ENVIRONMENT as SiteEnvironment) : 'development');
