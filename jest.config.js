module.exports = {
  testTimeout: 30000,
  maxWorkers: 1,
  projects: [{ displayName: 'unit', preset: 'ts-jest', testEnvironment: 'node', transform: { '^.+\\.ts$': ['ts-jest', { diagnostics: false }] }, moduleFileExtensions: ['ts', 'js', 'json'], rootDir: '.', testMatch: ['<rootDir>/src/**/*.unit.spec.ts'] }],
};
