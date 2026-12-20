process.env.NODE_ENV = 'test';
import { PARTNER_DEV_DEFAULTS } from '@kiorly/contracts';
import { testDatabaseUrl } from './db-url';
// Full --runInBand suite: TRUNCATE + flag seed in harness.reset() can exceed the 30s default late in the run.
jest.setTimeout(120_000);
process.env.DATABASE_URL = testDatabaseUrl();
process.env.JOBS_ENABLED = 'false';
process.env.PSP_MODE = 'sandbox-fake';
// 3 s, not 400 ms: under full-suite load the in-process fake Clinic can take longer than 400 ms to answer, which turned a normal call into a timeout and a 503
// (gate D financial-invariants, 3 Dec 2026). Tests that need an unresponsive Clinic use the fake's hang modes, which wait this long.
process.env.KIORLY_TIMEOUT_MS = '3000';
process.env.OIDC_ISSUER = 'http://localhost:4400';
process.env.OIDC_AUDIENCE = 'kiorly-api'; // the harness signs tokens for whatever audience this resolves to
// per-run private vault directory (like the per-run database): two jest runs on one machine must not share encrypted files
process.env.STORAGE_LOCAL_DIR = `.data/test-vault-${process.pid}`;

// MSG-REAL / launch guide 13.4: tests may exercise real adapters against fake vendors; production ignores this flag (common/providers/mode-guard.ts). Gate tests unset it.
process.env.INTEGRATION_MODES_EXEMPT = 'true';

// Harness sets KX_ENV=test (WS1): cfg().devOnly blanks partner secrets when not local, so FakePartner suites
// that rely on envConn (no registration) get PARTNER_NOT_CONFIGURED / "This partner is not connected".
// Pin the published contract defaults explicitly for the integration harness (never for real envs).
process.env.KIORLY_PHARMACY_CLIENT_KEY ??= PARTNER_DEV_DEFAULTS.pharmacy.clientKey;
process.env.KIORLY_PHARMACY_CLIENT_SECRET ??= PARTNER_DEV_DEFAULTS.pharmacy.clientSecret;
process.env.KIORLY_PHARMACY_WEBHOOK_SECRET ??= PARTNER_DEV_DEFAULTS.pharmacy.webhookSecret;
process.env.KIORLY_LAB_CLIENT_KEY ??= PARTNER_DEV_DEFAULTS.lab.clientKey;
process.env.KIORLY_LAB_CLIENT_SECRET ??= PARTNER_DEV_DEFAULTS.lab.clientSecret;
process.env.KIORLY_LAB_WEBHOOK_SECRET ??= PARTNER_DEV_DEFAULTS.lab.webhookSecret;
process.env.KIORLY_LAB_NURSE_CLIENT_KEY ??= PARTNER_DEV_DEFAULTS.labNurse.clientKey;
process.env.KIORLY_LAB_NURSE_CLIENT_SECRET ??= PARTNER_DEV_DEFAULTS.labNurse.clientSecret;

// Harness sets KX_ENV=test (non-local): rxSecretProblem() refuses the published RX_VERIFY default, so pin a
// fixture-only HMAC (>=32 chars, not a placeholder) so prescription QR /me/prescriptions stays exercisable in CI.
process.env.RX_VERIFY_HMAC_SECRET ??= 'kx_test_rx_verify_hmac_secret_32b_min_ok';
