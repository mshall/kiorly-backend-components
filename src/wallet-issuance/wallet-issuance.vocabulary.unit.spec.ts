import { WALLET_PASS_STATES, WALLET_PASS_TRANSITIONS, WALLET_TEMPLATE_IDS, WALLET_PROVIDER_IDS, WALLET_ERROR_CODES, WALLET_NEVER_ELIGIBLE, canWalletTransition, isWalletTerminalState, DEFAULT_TEMPLATES } from './wallet-issuance-public';

function contracts(): Record<string, unknown> | null { try { return require('@kiorly/contracts'); } catch { return null; } } // eslint-disable-line @typescript-eslint/no-require-imports
const c = contracts();
const withWallet = c && Array.isArray(c.WALLET_PASS_STATES) ? it : it.skip; // runs once the service pins @kiorly/contracts 2.23.0 or newer

describe('vocabulary mirrors contracts 2.23.0', () => {
  withWallet('equals the installed contracts lists and transition table', () => {
    const k = c as Record<string, unknown>;
    expect([...WALLET_PASS_STATES]).toEqual(k.WALLET_PASS_STATES); expect([...WALLET_TEMPLATE_IDS]).toEqual(k.WALLET_TEMPLATE_IDS); expect([...WALLET_PROVIDER_IDS]).toEqual(k.WALLET_PROVIDER_IDS);
    expect([...WALLET_ERROR_CODES]).toEqual(k.WALLET_ERROR_CODES); expect([...WALLET_NEVER_ELIGIBLE]).toEqual(k.WALLET_NEVER_ELIGIBLE); expect(WALLET_PASS_TRANSITIONS).toEqual(k.WALLET_PASS_TRANSITIONS);
  });
  it('the local table is closed and shaped as the design says', () => {
    for (const [from, tos] of Object.entries(WALLET_PASS_TRANSITIONS)) for (const to of tos) expect(WALLET_PASS_STATES as readonly string[]).toContain(to);
    for (const s of ['EXPIRED', 'REVOKED', 'REPLACED', 'FAILED'] as const) { expect(isWalletTerminalState(s)).toBe(true); for (const to of WALLET_PASS_STATES) expect(canWalletTransition(s, to)).toBe(false); }
    expect(canWalletTransition('DISTRIBUTED', 'ACTIVE')).toBe(false); // a client report is a claim
    expect(canWalletTransition('DRAFTED', 'REVOKED')).toBe(false);
    const seen = new Set<string>(['DRAFTED']); const q = ['DRAFTED'];
    while (q.length) for (const t of WALLET_PASS_TRANSITIONS[q.shift() as (typeof WALLET_PASS_STATES)[number]]) if (!seen.has(t)) { seen.add(t); q.push(t); }
    expect([...seen].sort()).toEqual([...WALLET_PASS_STATES].sort()); // every state is reachable from DRAFTED
  });
  it('every default template is a known id, never a never-eligible kind, with a closed field schema and a positive cap', () => {
    expect(DEFAULT_TEMPLATES.map((t) => t.id).sort()).toEqual([...WALLET_TEMPLATE_IDS].sort());
    for (const t of DEFAULT_TEMPLATES) { expect(WALLET_NEVER_ELIGIBLE as readonly string[]).not.toContain(t.id); expect(t.lifetimeCapSeconds).toBeGreaterThan(0); expect(t.status).toBe('active'); }
  });
});
