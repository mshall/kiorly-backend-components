import { allRegisteredOrigins, apiOrigins, callbackUrls, displayWebhook, outboundWebhookUrl, untrustedCallbackProblem, webOrigins, webhookPath } from './pay-url-registry';
import { deriveIntegrationState } from './pay-integration-state';
import { payRedirectAllowed } from './pay-redirect-allowlist';
import { PSP_NAMES } from './psp-config';

type E = Record<string, string | undefined>;
const T = (o: E = {}): E => ({ KX_ENV: 'test', ...o });
const CANON = 'https://api.test.kiorly.com/api/v1/pay/webhooks/paymob';
const LEGACY = 'https://api.test.kiorex.com/api/v1/pay/webhooks/paymob';

describe('payment URL registry', () => {
  it('shows the canonical Test webhook even when the deployment still carries the legacy host (the founder-reported defect)', () => {
    const d = displayWebhook('paymob', T({ PUBLIC_BASE_URL: 'https://api.test.kiorex.com' }));
    expect(d.url).toBe(CANON);
    expect(d.legacyUrls).toEqual([LEGACY]);
    expect(d.configuredOriginKind).toBe('legacy');
    expect(d.canonicalRouting).toBe('UNVERIFIED');
    expect(d.problems.join(' ')).toMatch(/legacy origin/);
  });
  it('canonical configuration is routable and clean', () => {
    const d = displayWebhook('paymob', T({ PUBLIC_BASE_URL: 'https://api.test.kiorly.com' }));
    expect(d).toMatchObject({ url: CANON, configuredOriginKind: 'canonical', canonicalRouting: 'ROUTABLE', problems: [] });
  });
  it('outbound keeps the configured legacy alias until canonical routing is evidenced, then switches', () => {
    expect(outboundWebhookUrl('paymob', T({ PUBLIC_BASE_URL: 'https://api.test.kiorex.com' }))).toBe(LEGACY);
    expect(outboundWebhookUrl('paymob', T({ PUBLIC_BASE_URL: 'https://api.test.kiorex.com', API_CANONICAL_ROUTABLE: 'true' }))).toBe(CANON);
  });
  it('an unregistered or cross-environment PUBLIC_BASE_URL is never used: no Test to Prod callback and no attacker host', () => {
    for (const bad of ['https://api.kiorly.com', 'https://api.pilot.kiorly.com', 'https://evil.example', 'https://api.test.kiorly.com.evil.example', 'http://api.test.kiorly.com']) {
      const o = apiOrigins(T({ PUBLIC_BASE_URL: bad }));
      expect(o.configuredKind).toBe('unregistered');
      expect(o.outbound).toBe('https://api.test.kiorly.com');
      expect(o.problems.length).toBeGreaterThan(0);
    }
    expect(apiOrigins({ KX_ENV: 'prod', PUBLIC_BASE_URL: 'https://api.test.kiorly.com' }).outbound).toBe('https://api.kiorly.com');
  });
  it.each(['test', 'staging', 'pilot', 'prod'])('every provider callback of %s is built from the registry, https, with the encoded payment id only', (envId) => {
    const env: E = { KX_ENV: envId, PUBLIC_BASE_URL: 'https://attacker.example', WEB_BASE_URL: 'https://attacker.example' };
    const api = envId === 'prod' ? 'https://api.kiorly.com' : `https://api.${envId}.kiorly.com`;
    const web = envId === 'prod' ? 'https://kiorly.com' : `https://${envId}.kiorly.com`;
    for (const psp of PSP_NAMES) {
      const u = callbackUrls(psp, 'pay 1&x=../y', env);
      expect(u.webhook).toBe(`${api}${webhookPath(psp)}`);
      for (const k of ['return', 'success', 'failure', 'cancel'] as const) {
        expect(u[k].startsWith(`${web}/pay/return?payment=pay%201%26x%3D..%2Fy`)).toBe(true);
        expect(new URL(u[k]).origin).toBe(web);
      }
    }
  });
  it('local development keeps its own origin (localhost) and has no legacy aliases', () => {
    const o = apiOrigins({ PUBLIC_BASE_URL: 'http://localhost:4000' });
    expect(o).toMatchObject({ envId: 'local', canonical: null, outbound: 'http://localhost:4000', configuredKind: 'local', canonicalRouting: 'LOCAL' });
    expect(webOrigins({}).outbound).toBe('http://localhost:5180');
  });
  it('configured provider callback URLs (Kashier) must be registered origins of the environment', () => {
    expect(untrustedCallbackProblem('K', 'https://api.test.kiorly.com/api/v1/pay/webhooks/kashier', T())).toBeNull();
    expect(untrustedCallbackProblem('K', 'https://api.test.kiorex.com/x', T())).toBeNull(); // temporary legacy alias
    expect(untrustedCallbackProblem('K', 'https://api.kiorly.com/x', T())).toMatch(/not a registered origin/); // Prod from Test
    expect(untrustedCallbackProblem('K', 'https://evil.example/x', T())).toMatch(/not a registered origin/);
    expect(untrustedCallbackProblem('K', 'http://api.test.kiorly.com/x', T())).toMatch(/https/);
    expect(untrustedCallbackProblem('K', 'https://u:p@api.test.kiorly.com/x', T())).toMatch(/credentials/);
    expect(untrustedCallbackProblem('K', undefined, T())).toBeNull();
    expect(untrustedCallbackProblem('K', 'http://localhost:4000/x', { NODE_ENV: 'development' })).toBeNull();
    expect(untrustedCallbackProblem('K', 'http://localhost:4000/x', { NODE_ENV: 'production' })).toMatch(/https/);
  });
  it('the redirect allow-list always accepts the canonical hosts of the environment and still refuses everything else', () => {
    const env = { ...T({ PUBLIC_BASE_URL: 'https://api.test.kiorex.com' }), NODE_ENV: 'production' } as NodeJS.ProcessEnv;
    expect(payRedirectAllowed('https://api.test.kiorly.com/api/v1/pay/fake-checkout/1', env)).toBe(true);
    expect(payRedirectAllowed('https://evil.example/x', env)).toBe(false);
  });
  it('registry shape: kiorly canonical, kiorex only as legacy, never the same origin twice', () => {
    const all = allRegisteredOrigins();
    expect(all.filter((o) => o.kind === 'canonical').every((o) => /(^|\.)kiorly\.com$/.test(new URL(o.origin).hostname))).toBe(true);
    expect(all.filter((o) => o.kind === 'legacy').every((o) => /kiorex\.com$/.test(new URL(o.origin).hostname))).toBe(true);
    expect(new Set(all.map((o) => o.origin)).size).toBe(all.length);
  });
});

describe('payment integration state', () => {
  const base = { real: true, enabled: true, ready: true, mode: 'sandbox' as const, selfTestOk: true, breakerState: 'CLOSED', liveProbe: null, liveApproved: true, hardProblems: 0 };
  it.each([
    [{ real: false }, 'NOT_CONFIGURED'],
    [{ enabled: false, ready: false }, 'NOT_CONFIGURED'],
    [{ enabled: false }, 'DISABLED'],
    [{ ready: false }, 'NOT_CONFIGURED'],
    [{}, 'CONFIGURED'],
    [{ liveProbe: { ok: true } }, 'SANDBOX_TESTED'],
    [{ liveProbe: { ok: false } }, 'DEGRADED'],
    [{ breakerState: 'OPEN' }, 'DEGRADED'],
    [{ selfTestOk: false }, 'DEGRADED'],
    [{ hardProblems: 1 }, 'DEGRADED'],
    [{ liveApproved: false }, 'CONFIGURED'],
    [{ mode: 'live', liveApproved: false }, 'LIVE_APPROVAL_REQUIRED'],
    [{ mode: 'live' }, 'CONFIGURED'],
    [{ mode: 'live', liveProbe: { ok: true } }, 'AVAILABLE'],
  ] as const)('%j -> %s', (o, state) => { expect(deriveIntegrationState({ ...base, ...o } as never).state).toBe(state); });
  it('never reports AVAILABLE or SANDBOX_TESTED without probe evidence', () => {
    for (const mode of ['sandbox', 'live'] as const) expect(['AVAILABLE', 'SANDBOX_TESTED']).not.toContain(deriveIntegrationState({ ...base, mode }).state);
  });
});
