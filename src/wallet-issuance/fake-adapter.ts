import { sha256 } from './ids';
import type { AdapterCapabilities, AdapterHealth, IssueRequest, IssueResult, IssuerAdapter, ProviderStatus, RevokeRequest, RevokeResult, UpdateRequest, UpdateResult, WalletOperation } from './types';
import { WALLET_DEVICE_CLASSES, WALLET_TEMPLATE_IDS, type WalletErrorCode, type WalletResult } from './vocabulary';

export interface FakeAdapterOptions {
  readonly id?: string;
  readonly regions?: readonly string[];
  readonly deviceClasses?: readonly (typeof WALLET_DEVICE_CLASSES)[number][];
  /** Operations the fake supports; omit `update` or `revoke` to exercise the explicit UNSUPPORTED path (the method is then absent, as on a real adapter). */
  readonly operations?: readonly WalletOperation[];
  readonly versions?: readonly number[];
  readonly types?: readonly (typeof WALLET_TEMPLATE_IDS)[number][];
}
/** The in-memory issuer used by tests and TEST. It signs nothing, holds no key, makes no network call and issues no real pass; `evidence` is FIXTURE_TESTED at most. */
export interface FakeIssuerAdapter extends IssuerAdapter {
  /** Make the next calls of an operation fail with a closed code (a count of calls, then back to success). */
  failNext(op: 'issue' | 'update' | 'revoke', code: WalletErrorCode, times?: number): void;
  /** Make the next call of an operation throw (a misbehaving adapter). */
  throwNext(op: 'issue' | 'update' | 'revoke'): void;
  readonly calls: { readonly issue: IssueRequest[]; readonly update: UpdateRequest[]; readonly revoke: RevokeRequest[] };
  readonly voided: ReadonlySet<string>;
  setConfigured(configured: boolean): void;
}

export function createFakeIssuerAdapter(opts: FakeAdapterOptions = {}): FakeIssuerAdapter {
  const operations = opts.operations ?? ['issue', 'update', 'revoke', 'status'];
  const versions = opts.versions ?? [1];
  const types = opts.types ?? WALLET_TEMPLATE_IDS;
  let configured = true;
  const failures: Record<string, Array<WalletErrorCode>> = { issue: [], update: [], revoke: [] };
  const throwers = new Set<string>();
  const calls = { issue: [] as IssueRequest[], update: [] as UpdateRequest[], revoke: [] as RevokeRequest[] };
  const voided = new Set<string>();
  const issued = new Map<string, number>();
  const gate = (op: 'issue' | 'update' | 'revoke'): WalletResult<never> | null => {
    if (throwers.delete(op)) throw new Error('fake adapter failure');
    if (!configured) return { ok: false, code: 'NOT_CONFIGURED' };
    const code = failures[op].shift();
    return code ? { ok: false, code } : null;
  };
  const adapter: FakeIssuerAdapter = {
    id: opts.id ?? 'fake',
    calls, voided,
    describe: (): AdapterCapabilities => ({
      types: Object.fromEntries(types.map((t) => [t, { versions, operations }])),
      regions: opts.regions ?? ['EG'],
      deviceClasses: opts.deviceClasses ?? ['ios', 'android', 'huawei'],
      signing: { method: 'none', rotation: 'manual' },
      evidence: 'FIXTURE_TESTED',
    }),
    health: async (): Promise<AdapterHealth> => ({ configured, evidence: 'FIXTURE_TESTED' }),
    async issue(req: IssueRequest): Promise<WalletResult<IssueResult>> {
      calls.issue.push(req);
      const f = gate('issue'); if (f) return f;
      issued.set(req.ref, req.revision);
      return { ok: true, value: { artifact: `fake:artifact:${sha256(`${req.passId}:${req.revision}`).slice(0, 24)}` } };
    },
    failNext(op, code, times = 1) { for (let i = 0; i < times; i++) failures[op].push(code); },
    throwNext(op) { throwers.add(op); },
    setConfigured(c) { configured = c; },
  };
  if (operations.includes('update')) adapter.update = async (req: UpdateRequest): Promise<WalletResult<UpdateResult>> => { calls.update.push(req); const f = gate('update'); if (f) return f; issued.set(req.ref, req.revision); return { ok: true, value: { updated: true } }; };
  if (operations.includes('revoke')) adapter.revoke = async (req: RevokeRequest): Promise<WalletResult<RevokeResult>> => { calls.revoke.push(req); const f = gate('revoke'); if (f) return f; voided.add(req.ref); return { ok: true, value: { voided: true } }; };
  if (operations.includes('status')) adapter.status = async (ref: string): Promise<WalletResult<ProviderStatus>> => ({ ok: true, value: { state: voided.has(ref) ? 'voided' : issued.has(ref) ? 'installed' : 'unknown' } });
  return adapter;
}
