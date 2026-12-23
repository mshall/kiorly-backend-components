module.exports = {
  testTimeout: 30000,
  maxWorkers: 1,
  projects: [
    { displayName: 'unit', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.unit.spec.ts'] },
    // Real PostgreSQL suites (claim/lease, FOR UPDATE SKIP LOCKED, fencing, heartbeat, JobLeader): `npm run test:outbox-db` with a reachable Postgres.
    // Each suite creates and drops its own private database on the admin URL (OUTBOX_TEST_ADMIN_URL, default: the shared local dev cluster on 5433).
    { displayName: 'outbox-db', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.outbox-db.spec.ts'], testTimeout: 120000 },
  ],
};
