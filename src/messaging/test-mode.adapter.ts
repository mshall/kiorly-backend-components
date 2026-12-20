type Env = Record<string, string | undefined>;
const norm = (channel: string, v: string) => (channel === 'EMAIL' ? v.trim().toLowerCase() : v.replace(/[^\d]/g, ''));

/** Allow-listed recipients of a channel in TEST MODE (`<KIND>_TEST_MODE=true`, list in `<KIND>_TEST_ALLOWLIST`): phone numbers compare by digits, e-mail addresses case-insensitively. */
export function testAllowlist(channel: string, env: Env = process.env): string[] {
  return (env[`${channel}_TEST_ALLOWLIST`] ?? '').split(',').map((x) => norm(channel, x)).filter(Boolean);
}
export const testModeOn = (channel: string, env: Env = process.env): boolean => env[`${channel}_TEST_MODE`] === 'true';

/**
 * The sandbox switch for a REAL messaging provider (enforced in ApprovalGatedAdapter on every send): while `<KIND>_TEST_MODE=true` a message goes out only to the allow-listed internal
 * recipients; everyone else gets TEST_MODE_RECIPIENT_BLOCKED (not retryable, no vendor call). Rehearsing a real vendor with test credentials can therefore never reach a patient.
 */
export const testBlocked = (channel: string, to: string, env: Env = process.env): boolean => channel !== 'PUSH' && testModeOn(channel, env) && !testAllowlist(channel, env).includes(norm(channel, to));
