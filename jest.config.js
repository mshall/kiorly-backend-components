module.exports = {
  testTimeout: 30000,
  maxWorkers: 1,
  projects: [
    { displayName: 'unit', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.unit.spec.ts'] },
    // Real PostgreSQL suites (claim/lease, FOR UPDATE SKIP LOCKED, fencing, heartbeat, JobLeader): `npm run test:outbox-db` with a reachable Postgres.
    // Each suite creates and drops its own private database on the admin URL (OUTBOX_TEST_ADMIN_URL, default: the shared local dev cluster on 5433).
    // P12-02-4a PgRateLimiter and the sendDirect/sendSecure budget order on a REAL PostgreSQL: `npm run test:limiter-db` (private database per run on LIMITER_TEST_ADMIN_URL, default the local cluster on 5433; dropped afterwards).
    { displayName: 'limiter-db', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.limiter-db.spec.ts'], testTimeout: 120000 },
    { displayName: 'outbox-db', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.outbox-db.spec.ts'], testTimeout: 120000 },
    // Accounting Period Engine, Pay adapter (U9) against a REAL PostgreSQL database: `npx jest --selectProjects period-db` with PERIOD_TEST_ADMIN_URL set; each suite creates and drops its own database.
    { displayName: 'period-db', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.period-db.spec.ts'], testTimeout: 120000 },
    // Kiorly Pay U2 recovery and holds posting layer on real PostgreSQL: `npm run test:pay-db` (private database per suite on PAY_TEST_ADMIN_URL, default the local cluster on 5433).
    { displayName: 'pay-db', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.pay-db.spec.ts'], testTimeout: 180000 },
    // Real S3-compatible server round-trips (W368): `npm run test:s3-server` with S3_TEST_ENDPOINT, S3_TEST_ACCESS_KEY, S3_TEST_SECRET_KEY set (a local container); skipped otherwise.
    { displayName: 's3-server', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.s3-server.spec.ts'], testTimeout: 120000 },
    // Country policy store (W501 CP-U3) against a REAL PostgreSQL: `npm run test:country-policy-db` (CP_TEST_ADMIN_URL, KIORLY_POLICY_GOVERNANCE_PATH = checkout of the policy-governance core). Each suite creates and drops its own private database.
    { displayName: 'country-policy-db', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.cpdb.spec.ts'], testTimeout: 120000 },
  ],
};
