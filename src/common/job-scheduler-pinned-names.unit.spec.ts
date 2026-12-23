import { RELAY_JOB_NAMES, isRelayJobName, jobSelection, pinnedJobName } from './job-scheduler';

describe('job names stay stable when a file moves', () => {
  it('the relay moved from prisma/data-split to outbox/data-split keeps its scheduler name, so JOBS_ONLY / JOBS_EXCLUDE / JOBS_RELAY values keep working', () => {
    expect(pinnedJobName('outbox/data-split/cross-db-events')).toBe('prisma/data-split/cross-db-events');
    expect(RELAY_JOB_NAMES).toContain(pinnedJobName('outbox/data-split/cross-db-events'));
    expect(isRelayJobName(pinnedJobName('outbox/data-split/cross-db-events'))).toBe(true);
    expect(jobSelection({ JOBS_RELAY: 'off' }, pinnedJobName('outbox/data-split/cross-db-events'))).toEqual({ allowed: false, reason: 'JOBS_RELAY=off' });
  });
  it('other names are not changed', () => {
    for (const n of ['outbox/outbox.service', 'common/some.cron', 'prisma/data-split/data-clients']) expect(pinnedJobName(n)).toBe(n);
  });
});
