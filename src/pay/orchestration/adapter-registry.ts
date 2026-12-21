import { createHmac } from 'node:crypto';
import { safeEqual } from '../../common/crypto';
import { ProviderError } from '../../common/providers/http';
import type { CheckoutAction } from '../psp-types';
import { FakePspAdapter, pspAdapter, type PspAdapter, type PspCapabilities, type PspStatus, type PspWebhookEvent } from '../psp';
import { providerBound } from '../provider-bound';
import { PSP_NAMES, resolveSettings, type PspName } from '../psp-config';
import type { ProviderAccount, ProviderEntry } from './types';

/**
 * Kiorly Pay adapter registry (mandate section 8, scenario A). The control-plane document says WHICH provider and account; this registry says which CODE serves an adapter name and at
 * which version. Adding a provider = one adapter file that calls `registerAdapter` + a document change (provider, account, capabilities) approved by two people. No product changes.
 * Nothing is loaded at runtime from outside the deployed code (no untrusted code).
 */
export interface AdapterManifest { adapter: string; version: string; description: string; webhookPath: string }
type Factory = (account: ProviderAccount, provider: ProviderEntry) => PspAdapter;
const REG = new Map<string, { manifest: AdapterManifest; make: Factory }>();

export function registerAdapter(manifest: AdapterManifest, make: Factory) { REG.set(manifest.adapter, { manifest, make }); }
export const registeredAdapters = () => [...REG.values()].map((r) => r.manifest);

/** The adapter for an account, or why there is none (the routing engine then treats the account as ineligible, with this reason). */
export function adapterFor(provider: ProviderEntry, account: ProviderAccount): { adapter: PspAdapter } | { problem: string } {
  const r = REG.get(provider.adapter);
  if (!r) return { problem: `ADAPTER_NOT_DEPLOYED:${provider.adapter}` };
  if (major(r.manifest.version) !== major(provider.adapterVersion)) return { problem: `ADAPTER_VERSION:${provider.adapter}@${r.manifest.version}!=${provider.adapterVersion}` };
  try { return { adapter: providerBound(r.make(account, provider)) }; } catch (e) { return { problem: `ADAPTER_UNAVAILABLE:${String((e as Error)?.message ?? e).slice(0, 120)}` }; } // missing credentials or a wrong environment never throws into routing
}
const major = (v: string) => v.split('.')[0];

// The platform's existing PSP adapters, reached through the existing factory (sandbox-fake in tests and local, the real-mode guard and breaker in real mode). Credentials still resolve per PSP
// from the environment; per-account secret references resolve once WS4's secret store port lands (until then one SANDBOX/LIVE account per provider per environment is supported).
for (const name of PSP_NAMES) registerAdapter({ adapter: name, version: '1.0.0', description: `platform ${name} adapter`, webhookPath: `/api/v1/pay/webhooks/${name}` }, (account) => (account.environment === 'SIMULATED' ? new FakePspAdapter(name as PspName) : pspAdapter(name, resolveSettings(name as PspName, '*'))));

/**
 * Synthetic reference provider (mandate section 37 A): a provider that exists only in code, behaves like a hosted-checkout PSP and is driven by a script for tests. SIMULATED only: it refuses
 * to serve a SANDBOX or LIVE account. It signs its webhooks with HMAC-SHA256 (header x-synthetic-signature) using SYNTHETIC_PSP_SECRET (a dev constant outside production).
 */
export type SyntheticOutcome = 'ok' | 'timeout' | 'reject' | 'unavailable' | 'bad_request';
export class SyntheticPspAdapter implements PspAdapter {
  static readonly script = new Map<string, SyntheticOutcome[]>(); // per account id: the next outcomes (tests)
  static readonly calls: Array<{ account: string; op: string; paymentId?: string; amountMinor?: number }> = [];
  static readonly state = new Map<string, PspStatus>(); // per payment id: what the provider thinks happened
  static reset() { this.script.clear(); this.calls.length = 0; this.state.clear(); }
  static secret() { const s = process.env.SYNTHETIC_PSP_SECRET; if (s) return s; if (process.env.NODE_ENV === 'production') throw new Error('SYNTHETIC_PSP_SECRET is not set'); return 'synthetic-dev-secret-not-for-production'; }
  static sign(raw: string) { return createHmac('sha256', SyntheticPspAdapter.secret()).update(raw).digest('hex'); }
  capabilities: PspCapabilities = { capture: true, void: true, status: true, partialRefund: true, hostedCheckout: true, cardFacts: false };
  constructor(public readonly name: PspName, private readonly accountId: string) {}
  private next(op: string, paymentId?: string, amountMinor?: number) {
    SyntheticPspAdapter.calls.push({ account: this.accountId, op, paymentId, amountMinor });
    const q = SyntheticPspAdapter.script.get(this.accountId) ?? []; const o = q.shift() ?? 'ok';
    if (o === 'timeout') throw new ProviderError('TIMEOUT', true);
    if (o === 'unavailable') throw new ProviderError('PROVIDER_UNAVAILABLE', true, 503);
    if (o === 'reject') throw new ProviderError('REJECTED', false, 402);
    if (o === 'bad_request') throw new ProviderError('INVALID_REQUEST', false, 400);
  }
  /** Every standard checkout action, by method family and channel (mandate section 24), so the product API and the apps can be tested against all of them. `auth` in the script = a 3DS step-up. */
  static readonly authNext = new Set<string>();
  async createCheckout(i: { paymentId: string; amountMinor: number; currency: string; channel?: string; methodFamily?: string }) {
    this.next('checkout', i.paymentId, i.amountMinor);
    const pspRef = `syn_${this.accountId}_${i.paymentId}`; const url = `https://synthetic.invalid/checkout/${i.paymentId}`;
    SyntheticPspAdapter.state.set(i.paymentId, { state: 'PENDING', amountMinor: i.amountMinor, currency: i.currency, pspRef });
    const exp = new Date(Date.now() + 48 * 3600_000).toISOString();
    const ins = (en: string, ar: string) => ({ en, ar });
    let action: CheckoutAction | undefined;
    if (SyntheticPspAdapter.authNext.delete(this.accountId)) action = { type: 'auth_challenge', url: `https://synthetic.invalid/3ds/${i.paymentId}`, expiresAt: exp };
    else if (i.methodFamily === 'cash_reference') action = { type: 'cash_reference', reference: `SYN${i.paymentId.slice(-8).toUpperCase()}`, expiresAt: exp, amountMinor: i.amountMinor, currency: i.currency, instructions: ins('Pay this reference at any partner outlet before it expires.', 'ادفع هذا الرقم المرجعي في أي منفذ شريك قبل انتهاء صلاحيته.') };
    else if (i.methodFamily === 'bank_transfer') action = { type: 'bank_transfer', reference: i.paymentId, beneficiaryLabel: 'Synthetic Bank Beneficiary', accountMasked: '****0000', amountMinor: i.amountMinor, currency: i.currency, instructions: ins('Transfer the exact amount with the reference.', 'حوّل المبلغ بالضبط مع الرقم المرجعي.') };
    else if (i.methodFamily === 'qr') action = { type: 'qr', kind: 'PROVIDER', content: `SYNQR|${i.paymentId}|${i.amountMinor}|${i.currency}`, expiresAt: exp };
    else if (i.channel === 'ios' || i.channel === 'android') action = { type: 'mobile_sdk_init', sdk: 'synthetic', payload: { sessionId: pspRef }, expiresAt: exp };
    return { pspRef, checkoutUrl: url, ...(action ? { action } : {}) };
  }
  verifyWebhook(raw: string, headers: Record<string, unknown>): PspWebhookEvent | null {
    const sig = String(headers['x-synthetic-signature'] ?? '');
    if (!sig || !safeEqual(sig, SyntheticPspAdapter.sign(raw))) return null;
    try { const ev = JSON.parse(raw) as PspWebhookEvent; return ev && typeof ev === 'object' && !Array.isArray(ev) ? ev : null; } catch { return null; }
  }
  async refund(i: { pspRef: string; refundId: string; amountMinor: number }) { this.next('refund', i.refundId, i.amountMinor); return { pspRefundRef: `syn_rf_${i.refundId}` }; }
  async capture(i: { paymentId: string; amountMinor: number }) { this.next('capture', i.paymentId, i.amountMinor); const s = SyntheticPspAdapter.state.get(i.paymentId); if (s) s.state = 'CAPTURED'; return { pspCaptureRef: `syn_cap_${i.paymentId}` }; }
  async void(i: { paymentId: string }) { this.next('void', i.paymentId); const s = SyntheticPspAdapter.state.get(i.paymentId); if (s) s.state = 'VOIDED'; return { pspVoidRef: `syn_void_${i.paymentId}` }; }
  async chargeToken(i: { paymentId: string; tokenRef: string; amountMinor: number; currency: string; initiator: 'CIT' | 'MIT' }) {
    this.next('token_charge', i.paymentId, i.amountMinor);
    const pspRef = `syn_tok_${this.accountId}_${i.paymentId}`;
    SyntheticPspAdapter.state.set(i.paymentId, { state: 'CAPTURED', amountMinor: i.amountMinor, currency: i.currency, pspRef });
    return { pspRef, state: 'CAPTURED' as const };
  }
  async status(i: { paymentId: string }): Promise<PspStatus> { this.next('status', i.paymentId); return SyntheticPspAdapter.state.get(i.paymentId) ?? { state: 'UNKNOWN' }; }
}
registerAdapter({ adapter: 'synthetic', version: '1.0.0', description: 'synthetic reference provider (SIMULATED only)', webhookPath: '/api/v1/pay/webhooks/<providerId>' }, (account) => {
  if (account.environment !== 'SIMULATED') throw new Error('The synthetic provider serves SIMULATED accounts only');
  return new SyntheticPspAdapter('kiorly_pay' as PspName, account.id);
});
