import { RATE_LIMITS, WALLET_POLICY, assertTtl } from './config';
import { ADMITTED_KQ2_RE, OPAQUE_ID_RE, PASS_ID_RE, REF_RE, REGION_RE, TOKEN_RE, defaultRandomBytes, keyedHash, newPassId, newRef, newToken, type RandomBytes } from './ids';
import { createTemplateRegistry, type TemplateDef, type TemplateRegistry } from './templates';
import {
  WalletIssuanceError, type AdapterCapabilities, type AuditSink, type CheckOutcome, type CommitBatch, type CreatePassInput, type DistributionResult, type DistributionTokenRecord,
  type InAppReason, type IssuerAdapter, type PassRecord, type PassView, type ProviderVoid, type RateLimiter, type RevokeOutcome, type RevocationEntry, type SignOutcome, type UpdateOutcome,
  type WalletActor, type WalletAuditEvent, type WalletAuditName, type WalletAuditReason, type WalletAuthorizer, type WalletOperation, type WalletOutboxEvent, type WalletStore,
} from './types';
import {
  WALLET_DEVICE_CLASSES, WALLET_REVOKE_REASONS, canWalletTransition, isWalletTerminalState, type WalletDeviceClass, type WalletPassState, type WalletRevokeReason,
} from './vocabulary';

export interface WalletIssuanceConfig {
  readonly store: WalletStore;
  readonly adapters: readonly IssuerAdapter[];
  readonly authorizer: WalletAuthorizer;
  readonly limiter: RateLimiter;
  /** Server-side key for the keyed hashes (secret manager), at least 32 bytes. Never stored next to the data, never logged. */
  readonly pepper: Buffer | string;
  readonly templates?: TemplateRegistry;
  /** Best-effort sink for denials and point-of-use checks (state changes are audited inside the store commit). */
  readonly audit?: AuditSink;
  readonly now?: () => number;
  readonly randomBytes?: RandomBytes;
  /** Kill switch `kuxf.wallet`. Default enabled. Off stops adapter issuance and updates only; revoke, the revocation list, point-of-use checks and expiry keep running. A throwing read counts as off. */
  readonly isEnabled?: () => boolean | Promise<boolean>;
  /** Per-provider kill switches `kuxf.wallet_apple|google|huawei`. Same semantics as `isEnabled`. */
  readonly isProviderEnabled?: (provider: string) => boolean | Promise<boolean>;
  /** Optional daily issuance cap per tenant (Control Center setting). Undefined = no cap. */
  readonly tenantDailyCap?: (tenantId: string) => number | undefined | Promise<number | undefined>;
}
export interface RequestContext { readonly subjectKey?: string }

export interface WalletIssuanceService {
  create(input: CreatePassInput): Promise<PassView>;
  authorize(passId: string, actor: WalletActor): Promise<PassView>;
  /** AUTHORIZED -> SIGNED through the adapter, or the in-app code when the cell is unsupported or switched off. */
  sign(passId: string, actor: WalletActor): Promise<SignOutcome>;
  /** The holder redeems the single-use distribution token: SIGNED -> DISTRIBUTED, returns the artifact once. */
  consumeDistribution(token: string, ctx: { tenantId: string; subjectRef: string; deviceClass: WalletDeviceClass; subjectKey?: string; actorId?: string }): Promise<DistributionResult>;
  /** A client report is a claim: DISTRIBUTED -> INSTALL_REPORTED. */
  reportInstall(passId: string, actor: WalletActor): Promise<PassView>;
  /** First provider-side signal (INSTALL_REPORTED -> ACTIVE, or UPDATED -> ACTIVE). */
  confirmActive(passId: string, actor: WalletActor): Promise<PassView>;
  update(passId: string, actor: WalletActor, change: { fields?: Readonly<Record<string, string>>; templateVersion?: number }): Promise<UpdateOutcome>;
  revoke(passId: string, actor: WalletActor, reason: WalletRevokeReason): Promise<RevokeOutcome>;
  revokeByRef(ref: string, actor: WalletActor, reason: WalletRevokeReason): Promise<RevokeOutcome>;
  replace(passId: string, actor: WalletActor, input: { idempotencyKey: string; ttlSeconds?: number }): Promise<{ replaced: PassView; next: PassView }>;
  /** Point of use. Never blocked by a kill switch. */
  check(tenantId: string, ref: string, ctx?: RequestContext, opts?: { recordUse?: boolean }): Promise<CheckOutcome>;
  get(passId: string, actor: WalletActor): Promise<PassView>;
  /** Authoritative list for the revocation endpoint (tenant scoped, cursor by sequence). */
  revocations(actor: WalletActor, afterSeq: number, limit?: number): Promise<readonly RevocationEntry[]>;
  /** Expires due passes (job). Returns how many. */
  sweepExpired(limit?: number): Promise<number>;
  /** Retries outstanding provider voids after revocation (job). Never gated by a kill switch. */
  retryPendingVoids(limit?: number): Promise<number>;
  /** The capability matrix rows from `describe()` plus the switch state (Control Center source). */
  capabilityMatrix(): Promise<ReadonlyArray<{ provider: string; capabilities: AdapterCapabilities; enabled: boolean }>>;
}

const LIVE_STATES: readonly WalletPassState[] = ['AUTHORIZED', 'SIGNED', 'DISTRIBUTED', 'INSTALL_REPORTED', 'ACTIVE', 'UPDATED'];
const STAFF_ROLES = ['STAFF', 'OPS', 'ADMIN', 'SYSTEM', 'PROVIDER'];
const SYSTEM = (tenantId: string): WalletActor => ({ tenantId, actorId: 'system', role: 'SYSTEM' });

export function createWalletIssuanceService(cfg: WalletIssuanceConfig): WalletIssuanceService {
  const pepper = typeof cfg.pepper === 'string' ? Buffer.from(cfg.pepper, 'utf8') : cfg.pepper;
  if (!cfg.store || !cfg.authorizer || !cfg.limiter || !Array.isArray(cfg.adapters) || !pepper || pepper.length < WALLET_POLICY.minPepperBytes) throw new WalletIssuanceError('WALLET_MISCONFIGURED');
  const adapters = new Map<string, IssuerAdapter>();
  for (const a of cfg.adapters) { if (!a || typeof a.id !== 'string' || adapters.has(a.id)) throw new WalletIssuanceError('WALLET_MISCONFIGURED'); adapters.set(a.id, a); }
  const templates = cfg.templates ?? createTemplateRegistry();
  const store = cfg.store;
  const now = cfg.now ?? Date.now;
  const rb = cfg.randomBytes ?? defaultRandomBytes;
  const walletOn = async (): Promise<boolean> => { try { return cfg.isEnabled ? !!(await cfg.isEnabled()) : true; } catch { return false; } };
  const providerOn = async (provider: string): Promise<boolean> => { try { return cfg.isProviderEnabled ? !!(await cfg.isProviderEnabled(provider)) : true; } catch { return false; } };

  // ---- audit and events ---------------------------------------------------------------------------------------------------------------------------------------------
  const audit = (event: WalletAuditName, outcome: WalletAuditEvent['outcome'], reason: WalletAuditReason, p: Partial<PassRecord> | null, f: { tenantId?: string; actorId?: string; from?: WalletPassState | null; to?: WalletPassState | null } = {}): WalletAuditEvent => ({
    event, at: now(), outcome, reason,
    tenantId: safeId(p?.tenantId ?? f.tenantId), actorId: safeId(f.actorId), passId: typeof p?.passId === 'string' && PASS_ID_RE.test(p.passId) ? p.passId : null,
    ref: typeof p?.ref === 'string' && ADMITTED_KQ2_RE.test(p.ref) ? p.ref : null, templateId: p?.templateId ?? null, provider: safeId(p?.provider),
    fromState: f.from ?? null, toState: f.to ?? null,
  });
  const safeId = (v: unknown): string | null => (typeof v === 'string' && OPAQUE_ID_RE.test(v) ? v : null);
  /** Best-effort denial audit: a failing sink never changes the outcome of a denial. */
  const deny = async (event: WalletAuditName, reason: WalletAuditReason, p: Partial<PassRecord> | null, f: { tenantId?: string; actorId?: string } = {}): Promise<void> => {
    if (!cfg.audit) return;
    try { await cfg.audit.record(audit(event, 'denied', reason, p, f)); } catch { /* denials are not blocked by the audit sink */ }
  };
  const stateEvent = (p: PassRecord, from: WalletPassState | null, to: WalletPassState, reasonCode: string, actor: WalletActor, t: number): WalletOutboxEvent => ({
    type: 'WalletPassStateChanged', aggregateId: p.ref,
    data: {
      eventVersion: 1, tenantId: p.tenantId, country: p.region, correlationId: p.correlationId, actorRole: actor.role, actorRef: actor.actorId, passRef: p.ref, templateId: p.templateId,
      templateVersion: p.templateVersion, provider: String(p.provider), ...(from ? { fromState: from } : {}), toState: to, revision: p.revision, reasonCode, changedAt: new Date(t).toISOString(),
    },
  });
  const revokedEvent = (p: PassRecord, reasonCode: string, providerVoid: 'PENDING' | 'DONE' | 'UNSUPPORTED' | 'FAILED', actor: WalletActor, t: number, replacedByRef?: string): WalletOutboxEvent => ({
    type: 'WalletPassRevoked', aggregateId: p.ref,
    data: {
      eventVersion: 1, tenantId: p.tenantId, country: p.region, correlationId: p.correlationId, actorRole: actor.role, actorRef: actor.actorId, passRef: p.ref, templateId: p.templateId,
      templateVersion: p.templateVersion, provider: String(p.provider), revokedAt: new Date(t).toISOString(), reasonCode, providerVoid, ...(replacedByRef ? { replacedByRef } : {}),
    },
  });
  const view = (p: PassRecord): PassView => ({ passId: p.passId, ref: p.ref, state: p.state, revision: p.revision, templateId: p.templateId, templateVersion: p.templateVersion, provider: String(p.provider), region: p.region, distribution: p.distribution, expiresAt: p.expiresAt });

  // ---- persistence helpers -----------------------------------------------------------------------------------------------------------------------------------------
  const commit = async (batch: CommitBatch): Promise<void> => {
    let ok: boolean;
    try { ok = await store.commit(batch); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
    if (!ok) throw new WalletIssuanceError('WALLET_CONFLICT');
  };
  const expectOf = (p: PassRecord): { state: WalletPassState; revision: number } => ({ state: p.state, revision: p.revision });
  /** The only way a state changes: the table of contracts 2.23.0 decides. */
  const move = (p: PassRecord, to: WalletPassState, patch: Partial<PassRecord> = {}): PassRecord => {
    if (!canWalletTransition(p.state, to)) throw new WalletIssuanceError('WALLET_ILLEGAL_TRANSITION');
    return { ...p, ...patch, state: to };
  };
  const limit = async (key: string, cfgLimit: { limit: number; windowMs: number }, p: Partial<PassRecord> | null, f: { tenantId?: string; actorId?: string }): Promise<void> => {
    let allowed = false;
    try { allowed = (await cfg.limiter.hit(key, cfgLimit.limit, cfgLimit.windowMs)).allowed; } catch { allowed = false; } // an unavailable limiter fails closed
    if (!allowed) { await deny('wallet.rate_limited', 'rate_limited', p, f); throw new WalletIssuanceError('WALLET_RATE_LIMITED'); }
  };
  const supports = (a: IssuerAdapter, p: PassRecord, op: WalletOperation, version = p.templateVersion): boolean => {
    let d: AdapterCapabilities;
    try { d = a.describe(); } catch { return false; }
    const t = d.types[p.templateId];
    return !!t && t.versions.includes(version) && t.operations.includes(op) && d.regions.includes(p.region) && d.deviceClasses.includes(p.deviceClass);
  };
  const SUPPORT_OP: Record<'issue' | 'update' | 'revoke', 'issue' | 'update' | 'revoke'> = { issue: 'issue', update: 'update', revoke: 'revoke' };

  /** Loads a pass the actor may act on. Unknown, other-tenant and other-subject passes are the same NOT_FOUND. */
  const loadFor = async (passId: string, actor: WalletActor): Promise<PassRecord> => {
    if (typeof passId !== 'string' || !PASS_ID_RE.test(passId) || !actorOk(actor)) { await deny('wallet.denied', 'not_found', null, { tenantId: actor?.tenantId, actorId: actor?.actorId }); throw new WalletIssuanceError('WALLET_NOT_FOUND'); }
    let p: PassRecord | null;
    try { p = await store.getPass(passId); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
    if (!p || !mayAct(p, actor)) { await deny('wallet.denied', 'not_found', null, { tenantId: actor.tenantId, actorId: actor.actorId }); throw new WalletIssuanceError('WALLET_NOT_FOUND'); }
    return p;
  };
  const actorOk = (a: WalletActor): boolean => !!a && !!safeId(a.tenantId) && !!safeId(a.actorId) && ['PATIENT', 'STAFF', 'SYSTEM', 'OPS', 'ADMIN', 'PROVIDER'].includes(a.role) && (a.role !== 'PATIENT' || !!safeId(a.subjectRef));
  const mayAct = (p: PassRecord, a: WalletActor): boolean => p.tenantId === a.tenantId && (a.role === 'PATIENT' ? a.subjectRef === p.subjectRef : STAFF_ROLES.includes(a.role));
  /** A live pass whose time is up becomes EXPIRED here (lazily, in the caller's request) and the caller then sees the terminal state. */
  const expireIfDue = async (p: PassRecord): Promise<PassRecord> => {
    const t = now();
    if (isWalletTerminalState(p.state) || t < p.expiresAt) return p;
    const next = move(p, 'EXPIRED', { endedReason: 'EXPIRED' });
    await commit({ writes: [{ record: next, expected: expectOf(p) }], events: [stateEvent(next, p.state, 'EXPIRED', 'EXPIRED', SYSTEM(p.tenantId), t)], audit: [audit('wallet.pass.expired', 'ok', 'expired', next, { actorId: 'system', from: p.state, to: 'EXPIRED' })] });
    return next;
  };
  const tenantCap = async (tenantId: string, p: Partial<PassRecord> | null): Promise<void> => {
    let cap: number | undefined;
    try { cap = cfg.tenantDailyCap ? await cfg.tenantDailyCap(tenantId) : undefined; } catch { cap = 0; }
    if (cap === undefined) return;
    await limit(`cap:${tenantId}`, { limit: Math.max(0, cap), windowMs: RATE_LIMITS.tenantDaily.windowMs }, p, { tenantId });
  };

  const fingerprint = (i: CreatePassInput, t: TemplateDef, fields: Record<string, string>): string =>
    keyedHash(pepper, 'req', JSON.stringify([i.subjectRef, t.id, t.version, i.provider, i.region, i.deviceClass, Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)), i.ttlSeconds ?? null, i.admittedRef ?? null]));

  const mintToken = async (p: PassRecord, t: number): Promise<{ token: string; rec: DistributionTokenRecord }> => {
    const token = newToken(rb);
    return { token, rec: { tokenHash: keyedHash(pepper, 'dist', token), passId: p.passId, tenantId: p.tenantId, subjectRef: p.subjectRef, deviceClass: p.deviceClass, createdAt: t, expiresAt: t + WALLET_POLICY.distributionTokenTtlSeconds * 1000, consumedAt: null } };
  };

  /** Best-effort provider void after the revocation is committed. Never gated by a kill switch. Returns the new void state (written back with a metadata compare-and-set). */
  const voidAtProvider = async (p: PassRecord, actor: WalletActor, replacedByRef?: string): Promise<PassRecord> => {
    if (p.providerVoid !== 'PENDING') return p;
    const a = adapters.get(String(p.provider));
    let outcome: ProviderVoid = 'PENDING';
    if (!a || typeof a.revoke !== 'function') outcome = 'UNSUPPORTED';
    else {
      let r: Awaited<ReturnType<NonNullable<IssuerAdapter['revoke']>>>;
      try { r = await a.revoke({ passId: p.passId, ref: p.ref, tenantId: p.tenantId, templateId: p.templateId, idempotencyKey: `${p.passId}:void` }); } catch { r = { ok: false, code: 'TRANSIENT' }; }
      outcome = r.ok ? 'DONE' : r.code === 'UNSUPPORTED' ? 'UNSUPPORTED' : r.code === 'TRANSIENT' || r.code === 'RATE_LIMITED' || r.code === 'NOT_CONFIGURED' ? 'PENDING' : 'FAILED';
    }
    if (outcome === 'PENDING') return p; // the retry job picks it up
    const t = now(); const next = { ...p, providerVoid: outcome };
    try { await commit({ writes: [{ record: next, expected: expectOf(p) }], events: [revokedEvent(next, p.endedReason ?? 'REVOKED', outcome, actor, t, replacedByRef)], audit: [audit('wallet.pass.revoked', outcome === 'FAILED' ? 'error' : 'ok', outcome === 'FAILED' ? 'provider_error' : 'ok', next, { actorId: actor.actorId, from: p.state, to: p.state })] }); return next; } catch { return p; }
  };

  const svc: WalletIssuanceService = {
    async create(input) {
      const t = now();
      const a = input?.actor;
      if (!actorOk(a) || !safeId(input.subjectRef) || !safeId(input.idempotencyKey) || input.idempotencyKey.length > WALLET_POLICY.maxIdempotencyKeyLength || !REGION_RE.test(String(input.region))
        || !(WALLET_DEVICE_CLASSES as readonly string[]).includes(input.deviceClass) || !safeId(input.provider) || (input.correlationId !== undefined && !safeId(input.correlationId))
        || (a.role === 'PATIENT' && a.subjectRef !== input.subjectRef)) { await deny('wallet.denied', 'invalid_input', null, { tenantId: a?.tenantId, actorId: a?.actorId }); throw new WalletIssuanceError('WALLET_INVALID_INPUT'); }
      let def: TemplateDef;
      try { def = templates.resolveForNewPass(String(input.templateId), input.templateVersion); } catch (e) { await deny('wallet.denied', 'template', null, { tenantId: a.tenantId, actorId: a.actorId }); throw e; }
      let fields: Record<string, string>;
      try { fields = templates.validateFields(def, input.fields); } catch (e) { await deny('wallet.denied', 'invalid_input', null, { tenantId: a.tenantId, actorId: a.actorId }); throw e; }
      if (input.admittedRef !== undefined && (def.id !== 'passport_ref' || !ADMITTED_KQ2_RE.test(input.admittedRef))) { await deny('wallet.denied', 'invalid_input', null, { tenantId: a.tenantId, actorId: a.actorId }); throw new WalletIssuanceError('WALLET_INVALID_INPUT'); }
      let ttl: number;
      try { ttl = assertTtl(input.ttlSeconds ?? def.lifetimeCapSeconds, def.lifetimeCapSeconds); } catch (e) { await deny('wallet.denied', 'invalid_input', null, { tenantId: a.tenantId, actorId: a.actorId }); throw e; }
      const requestHash = fingerprint(input, def, fields);
      let existing: PassRecord | null;
      try { existing = await store.findByIdempotency(a.tenantId, input.idempotencyKey); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
      if (existing) {
        if (existing.requestHash !== requestHash) { await deny('wallet.denied', 'idempotency_conflict', existing, { actorId: a.actorId }); throw new WalletIssuanceError('WALLET_IDEMPOTENCY_CONFLICT'); }
        return view(existing);
      }
      await limit(`create:${a.tenantId}:${a.actorId}`, RATE_LIMITS.createPerActor, null, { tenantId: a.tenantId, actorId: a.actorId });
      await tenantCap(a.tenantId, null);
      const rec: PassRecord = {
        passId: newPassId(rb), ref: input.admittedRef ?? newRef(rb), tenantId: a.tenantId, subjectRef: input.subjectRef, templateId: def.id, templateVersion: def.version, provider: input.provider,
        region: input.region, deviceClass: input.deviceClass, state: 'DRAFTED', revision: 1, distribution: 'pending', fields, createdAt: t, expiresAt: t + ttl * 1000, createdBy: a.actorId,
        idempotencyKey: input.idempotencyKey, requestHash, artifact: null, providerVoid: 'NONE', replacedByRef: null, endedReason: null, correlationId: input.correlationId ?? newPassId(rb),
      };
      await commit({ writes: [{ record: rec, expected: null }], events: [stateEvent(rec, null, 'DRAFTED', 'CREATED', a, t)], audit: [audit('wallet.pass.created', 'ok', 'ok', rec, { actorId: a.actorId, to: 'DRAFTED' })] });
      return view(rec);
    },

    async authorize(passId, actor) {
      const t = now();
      let p = await loadFor(passId, actor);
      p = await expireIfDue(p);
      if (p.state === 'AUTHORIZED' || (!isWalletTerminalState(p.state) && p.state !== 'DRAFTED')) return view(p); // already past this step: idempotent
      if (p.state !== 'DRAFTED') throw new WalletIssuanceError('WALLET_ILLEGAL_TRANSITION');
      const def = templates.get(p.templateId, p.templateVersion);
      await limit(`authorize:${actor.tenantId}:${actor.actorId}`, RATE_LIMITS.authorizePerActor, p, { tenantId: actor.tenantId, actorId: actor.actorId });
      let allowed = actor.consent === true && (!def?.requiresStepUp || actor.stepUp === true);
      if (allowed) { try { allowed = !!(await cfg.authorizer.canIssue({ actor, subjectRef: p.subjectRef, templateId: p.templateId, provider: String(p.provider) })); } catch { allowed = false; } }
      if (!allowed) { await deny('wallet.denied', 'not_authorized', p, { actorId: actor.actorId }); throw new WalletIssuanceError('WALLET_NOT_AUTHORIZED'); }
      const next = move(p, 'AUTHORIZED');
      await commit({ writes: [{ record: next, expected: expectOf(p) }], events: [stateEvent(next, 'DRAFTED', 'AUTHORIZED', 'AUTHORIZED', actor, t)], audit: [audit('wallet.pass.authorized', 'ok', 'ok', next, { actorId: actor.actorId, from: 'DRAFTED', to: 'AUTHORIZED' })] });
      return view(next);
    },

    async sign(passId, actor) {
      let p = await loadFor(passId, actor);
      p = await expireIfDue(p);
      const t = now();
      const fallback = async (reason: InAppReason): Promise<SignOutcome> => {
        if (cfg.audit) { try { await cfg.audit.record(audit('wallet.pass.fallback_in_app', 'ok', reason === 'KILL_SWITCH' ? 'kill_switch' : reason === 'NOT_CONFIGURED' ? 'not_configured' : reason === 'UNSUPPORTED' ? 'unsupported' : 'provider_error', p, { actorId: actor.actorId })); } catch { /* best effort */ } }
        return { kind: 'in_app_code', pass: view(p), code: p.ref, reason };
      };
      if (p.state === 'SIGNED' && p.artifact) { // retry after a lost response: a new single-use token, the old one dies with the first consumption
        await limit(`sign:${p.tenantId}:${p.subjectRef}`, RATE_LIMITS.signPerSubject, p, { tenantId: p.tenantId, actorId: actor.actorId });
        const { token, rec } = await mintToken(p, t);
        await commit({ writes: [], tokens: [rec], events: [], audit: [audit('wallet.pass.signed', 'ok', 'ok', p, { actorId: actor.actorId, from: 'SIGNED', to: 'SIGNED' })] });
        return { kind: 'wallet', pass: view(p), distributionToken: token, tokenExpiresAt: rec.expiresAt };
      }
      if (p.state !== 'AUTHORIZED') throw new WalletIssuanceError('WALLET_ILLEGAL_TRANSITION');
      await limit(`sign:${p.tenantId}:${p.subjectRef}`, RATE_LIMITS.signPerSubject, p, { tenantId: p.tenantId, actorId: actor.actorId });
      if (!(await walletOn()) || !(await providerOn(String(p.provider)))) return fallback('KILL_SWITCH');
      const adapter = adapters.get(String(p.provider));
      if (!adapter || !supports(adapter, p, SUPPORT_OP.issue)) return fallback('UNSUPPORTED');
      let r: Awaited<ReturnType<IssuerAdapter['issue']>>;
      try {
        r = await adapter.issue({ passId: p.passId, ref: p.ref, tenantId: p.tenantId, templateId: p.templateId, templateVersion: p.templateVersion, region: p.region, deviceClass: p.deviceClass, revision: p.revision, expiresAt: p.expiresAt, fields: p.fields, idempotencyKey: `${p.passId}:${p.revision}:issue` });
      } catch { r = { ok: false, code: 'TRANSIENT' }; } // provider text is never kept; a throw is a transient failure, not a control path
      if (!r.ok) {
        if (r.code === 'UNSUPPORTED') return fallback('UNSUPPORTED');
        if (r.code === 'NOT_CONFIGURED') return fallback('NOT_CONFIGURED');
        if (r.code === 'TRANSIENT' || r.code === 'RATE_LIMITED') return fallback('TRANSIENT');
        const failed = move(p, 'FAILED', { endedReason: r.code });
        await commit({ writes: [{ record: failed, expected: expectOf(p) }], events: [stateEvent(failed, p.state, 'FAILED', `ADAPTER_${r.code}`, actor, t)], audit: [audit('wallet.pass.failed', 'error', 'provider_error', failed, { actorId: actor.actorId, from: p.state, to: 'FAILED' })] });
        return { kind: 'failed', pass: view(failed), code: r.code };
      }
      const signed = move(p, 'SIGNED', { artifact: r.value.artifact, distribution: 'wallet' });
      const { token, rec } = await mintToken(signed, t);
      await commit({ writes: [{ record: signed, expected: expectOf(p) }], tokens: [rec], events: [stateEvent(signed, 'AUTHORIZED', 'SIGNED', 'SIGNED', actor, t)], audit: [audit('wallet.pass.signed', 'ok', 'ok', signed, { actorId: actor.actorId, from: 'AUTHORIZED', to: 'SIGNED' })] });
      return { kind: 'wallet', pass: view(signed), distributionToken: token, tokenExpiresAt: rec.expiresAt };
    },

    async consumeDistribution(token, ctx) {
      const t = now();
      const ok = !!ctx && !!safeId(ctx.tenantId) && !!safeId(ctx.subjectRef) && (WALLET_DEVICE_CLASSES as readonly string[]).includes(ctx.deviceClass);
      if (!ok) { await deny('wallet.replay_denied', 'token_invalid', null, { tenantId: ctx?.tenantId }); throw new WalletIssuanceError('WALLET_TOKEN_INVALID'); }
      await limit(`consume:${safeId(ctx.subjectKey) ?? `${ctx.tenantId}:${ctx.subjectRef}`}`, RATE_LIMITS.consumePerSubject, null, { tenantId: ctx.tenantId });
      const bad = async (p: PassRecord | null): Promise<never> => { await deny('wallet.replay_denied', 'token_invalid', p, { tenantId: ctx.tenantId }); throw new WalletIssuanceError('WALLET_TOKEN_INVALID'); };
      if (typeof token !== 'string' || !TOKEN_RE.test(token)) return bad(null);
      let rec: DistributionTokenRecord | null;
      try { rec = await store.consumeToken(keyedHash(pepper, 'dist', token), { tenantId: ctx.tenantId, subjectRef: ctx.subjectRef, deviceClass: ctx.deviceClass }, t); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
      if (!rec) return bad(null); // unknown, replayed, expired, other subject and other device class are one answer
      let p: PassRecord | null;
      try { p = await store.getPass(rec.passId); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
      if (!p || p.tenantId !== ctx.tenantId || p.state !== 'SIGNED' || !p.artifact || t >= p.expiresAt) return bad(p);
      let revoked = false;
      try { revoked = await store.isRevoked(p.tenantId, p.ref); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
      if (revoked) return bad(p);
      const artifact = p.artifact;
      const holder = safeId(ctx.actorId) ?? 'holder'; // the subject handle itself never goes into an event or an audit row
      const next = move(p, 'DISTRIBUTED', { artifact: null });
      try { await commit({ writes: [{ record: next, expected: expectOf(p) }], events: [stateEvent(next, 'SIGNED', 'DISTRIBUTED', 'DISTRIBUTED', { tenantId: p.tenantId, actorId: holder, role: 'PATIENT', subjectRef: ctx.subjectRef }, t)], audit: [audit('wallet.pass.distributed', 'ok', 'ok', next, { actorId: holder, from: 'SIGNED', to: 'DISTRIBUTED' })] }); } catch (e) {
        if (e instanceof WalletIssuanceError && e.code === 'WALLET_CONFLICT') return bad(p);
        throw e;
      }
      return { pass: view(next), artifact };
    },

    async reportInstall(passId, actor) {
      const t = now();
      let p = await loadFor(passId, actor);
      p = await expireIfDue(p);
      if (['INSTALL_REPORTED', 'ACTIVE', 'UPDATED'].includes(p.state)) return view(p);
      const next = move(p, 'INSTALL_REPORTED');
      await commit({ writes: [{ record: next, expected: expectOf(p) }], events: [stateEvent(next, 'DISTRIBUTED', 'INSTALL_REPORTED', 'INSTALL_REPORTED', actor, t)], audit: [audit('wallet.pass.install_reported', 'ok', 'ok', next, { actorId: actor.actorId, from: 'DISTRIBUTED', to: 'INSTALL_REPORTED' })] });
      return view(next);
    },

    async confirmActive(passId, actor) {
      const t = now();
      let p = await loadFor(passId, actor);
      p = await expireIfDue(p);
      if (p.state === 'ACTIVE') return view(p);
      const next = move(p, 'ACTIVE');
      await commit({ writes: [{ record: next, expected: expectOf(p) }], events: [stateEvent(next, p.state, 'ACTIVE', 'ACTIVATED', actor, t)], audit: [audit('wallet.pass.activated', 'ok', 'ok', next, { actorId: actor.actorId, from: p.state, to: 'ACTIVE' })] });
      return view(next);
    },

    async update(passId, actor, change) {
      const t = now();
      let p = await loadFor(passId, actor);
      p = await expireIfDue(p);
      if (p.state !== 'ACTIVE' && !(p.state === 'AUTHORIZED')) throw new WalletIssuanceError('WALLET_ILLEGAL_TRANSITION');
      if (actor.role === 'PATIENT') throw new WalletIssuanceError('WALLET_NOT_AUTHORIZED'); // template and data changes are issuer-side actions
      await limit(`update:${actor.tenantId}:${actor.actorId}`, RATE_LIMITS.updatePerActor, p, { tenantId: actor.tenantId, actorId: actor.actorId });
      const version = change.templateVersion ?? p.templateVersion;
      const def = templates.get(p.templateId, version);
      if (!def || def.status === 'draft' || (def.status === 'retired' && version !== p.templateVersion)) throw new WalletIssuanceError(def ? 'WALLET_TEMPLATE_RETIRED' : 'WALLET_TEMPLATE_UNKNOWN');
      const fields = templates.validateFields(def, change.fields ?? p.fields);
      const revision = p.revision + 1;
      if (p.state === 'AUTHORIZED') { // nothing is on a phone yet: a server-side revision only, no provider call, no state change
        const next = { ...p, templateVersion: version, fields, revision };
        await commit({ writes: [{ record: next, expected: expectOf(p) }], events: [], audit: [audit('wallet.pass.updated', 'ok', 'ok', next, { actorId: actor.actorId, from: 'AUTHORIZED', to: 'AUTHORIZED' })] });
        return { ok: true, pass: view(next) };
      }
      if (!(await walletOn()) || !(await providerOn(String(p.provider)))) return { ok: false, code: 'UNSUPPORTED', reason: 'KILL_SWITCH', replaceInstead: false };
      const adapter = adapters.get(String(p.provider));
      const target = { ...p, templateVersion: version, fields, revision };
      if (!adapter || typeof adapter.update !== 'function' || !supports(adapter, target, SUPPORT_OP.update, version)) return { ok: false, code: 'UNSUPPORTED', reason: 'UNSUPPORTED', replaceInstead: true };
      let r: Awaited<ReturnType<NonNullable<IssuerAdapter['update']>>>;
      try { r = await adapter.update({ passId: p.passId, ref: p.ref, tenantId: p.tenantId, templateId: p.templateId, templateVersion: version, region: p.region, deviceClass: p.deviceClass, revision, previousRevision: p.revision, expiresAt: p.expiresAt, fields, idempotencyKey: `${p.passId}:${revision}:update` }); } catch { r = { ok: false, code: 'TRANSIENT' }; }
      if (!r.ok) return { ok: false, code: r.code, reason: r.code === 'UNSUPPORTED' ? 'UNSUPPORTED' : r.code === 'NOT_CONFIGURED' ? 'NOT_CONFIGURED' : r.code === 'PROVIDER_REJECTED' || r.code === 'INVALID' ? 'PROVIDER_REJECTED' : 'TRANSIENT', replaceInstead: r.code === 'UNSUPPORTED' };
      const updated = move(p, 'UPDATED', { templateVersion: version, fields, revision });
      const active = move(updated, 'ACTIVE');
      await commit({
        writes: [{ record: active, expected: expectOf(p) }],
        events: [stateEvent(updated, 'ACTIVE', 'UPDATED', 'UPDATED', actor, t), stateEvent(active, 'UPDATED', 'ACTIVE', 'UPDATED', actor, t)],
        audit: [audit('wallet.pass.updated', 'ok', 'ok', active, { actorId: actor.actorId, from: 'ACTIVE', to: 'ACTIVE' })],
      });
      return { ok: true, pass: view(active) };
    },

    async revoke(passId, actor, reason) { return revokeLoaded(await loadFor(passId, actor), actor, reason); },
    async revokeByRef(ref, actor, reason) {
      if (typeof ref !== 'string' || !ADMITTED_KQ2_RE.test(ref) || !actorOk(actor)) { await deny('wallet.denied', 'not_found', null, { tenantId: actor?.tenantId, actorId: actor?.actorId }); throw new WalletIssuanceError('WALLET_NOT_FOUND'); }
      let p: PassRecord | null;
      try { p = await store.getPassByRef(ref); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
      if (!p || !mayAct(p, actor)) { await deny('wallet.denied', 'not_found', null, { tenantId: actor.tenantId, actorId: actor.actorId }); throw new WalletIssuanceError('WALLET_NOT_FOUND'); }
      return revokeLoaded(p, actor, reason);
    },

    async replace(passId, actor, input) {
      const t = now();
      let p = await loadFor(passId, actor);
      if (!safeId(input?.idempotencyKey) || input.idempotencyKey.length > WALLET_POLICY.maxIdempotencyKeyLength) throw new WalletIssuanceError('WALLET_INVALID_INPUT');
      if (p.state === 'REPLACED' && p.replacedByRef) { // idempotent retry
        const next = await store.getPassByRef(p.replacedByRef);
        if (next && next.idempotencyKey === input.idempotencyKey) return { replaced: view(p), next: view(next) };
        throw new WalletIssuanceError('WALLET_IDEMPOTENCY_CONFLICT');
      }
      p = await expireIfDue(p);
      if (p.state !== 'ACTIVE' && p.state !== 'UPDATED') throw new WalletIssuanceError('WALLET_ILLEGAL_TRANSITION');
      const def = templates.resolveForNewPass(p.templateId); // a replacement is issued on the latest active template version
      let allowed = actor.consent === true && (!def.requiresStepUp || actor.stepUp === true);
      if (allowed) { try { allowed = !!(await cfg.authorizer.canIssue({ actor, subjectRef: p.subjectRef, templateId: p.templateId, provider: String(p.provider) })); } catch { allowed = false; } }
      if (!allowed) { await deny('wallet.denied', 'not_authorized', p, { actorId: actor.actorId }); throw new WalletIssuanceError('WALLET_NOT_AUTHORIZED'); }
      await limit(`create:${actor.tenantId}:${actor.actorId}`, RATE_LIMITS.createPerActor, p, { tenantId: actor.tenantId, actorId: actor.actorId });
      await tenantCap(actor.tenantId, p);
      const fields = templates.validateFields(def, p.fields);
      const ttl = assertTtl(input.ttlSeconds ?? def.lifetimeCapSeconds, def.lifetimeCapSeconds);
      const nextRef = newRef(rb);
      const requestHash = keyedHash(pepper, 'req', JSON.stringify(['replace', p.passId, input.ttlSeconds ?? null]));
      const next: PassRecord = {
        ...p, passId: newPassId(rb), ref: nextRef, templateVersion: def.version, fields, state: 'DRAFTED', revision: 1, distribution: 'pending', createdAt: t, expiresAt: t + ttl * 1000,
        createdBy: actor.actorId, idempotencyKey: input.idempotencyKey, requestHash, artifact: null, providerVoid: 'NONE', replacedByRef: null, endedReason: null,
      };
      const old = move(p, 'REPLACED', { replacedByRef: nextRef, endedReason: 'REPLACED', providerVoid: p.distribution === 'wallet' ? 'PENDING' : 'NONE' });
      const entry: RevocationEntry = { ref: p.ref, tenantId: p.tenantId, passId: p.passId, revokedAt: t, reasonCode: 'REPLACED' };
      await commit({
        writes: [{ record: old, expected: expectOf(p) }, { record: next, expected: null }], revocations: [entry],
        events: [stateEvent(old, p.state, 'REPLACED', 'REPLACED', actor, t), revokedEvent(old, 'REPLACED', old.providerVoid === 'PENDING' ? 'PENDING' : 'DONE', actor, t, nextRef), stateEvent(next, null, 'DRAFTED', 'CREATED', actor, t)],
        audit: [audit('wallet.pass.replaced', 'ok', 'replaced', old, { actorId: actor.actorId, from: p.state, to: 'REPLACED' }), audit('wallet.pass.created', 'ok', 'ok', next, { actorId: actor.actorId, to: 'DRAFTED' })],
      });
      const finished = await voidAtProvider(old, actor, nextRef);
      return { replaced: view(finished), next: view(next) };
    },

    async check(tenantId, ref, ctx, opts) {
      const subject = safeId(ctx?.subjectKey) ?? 'anonymous';
      await limit(`check:${safeId(tenantId) ?? 'x'}:${subject}`, RATE_LIMITS.checkPerSubject, null, { tenantId: safeId(tenantId) ?? undefined });
      const unknown: CheckOutcome = { valid: false, reason: 'unknown' };
      if (!safeId(tenantId) || typeof ref !== 'string' || !ADMITTED_KQ2_RE.test(ref)) return unknown;
      let p: PassRecord | null; let revoked: boolean;
      try { p = await store.getPassByRef(ref); revoked = p && p.tenantId === tenantId ? await store.isRevoked(tenantId, ref) : false; } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
      if (!p || p.tenantId !== tenantId) { await deny('wallet.check', 'not_found', null, { tenantId }); return unknown; } // other tenants cannot tell a foreign reference from a missing one
      if (revoked || p.state === 'REVOKED' || p.state === 'REPLACED') { await deny('wallet.check', 'revoked', p); return { valid: false, reason: 'revoked' }; } // the authoritative list wins over any stale state
      if (p.state === 'EXPIRED' || now() >= p.expiresAt) { await deny('wallet.check', 'expired', p); return { valid: false, reason: 'expired' }; }
      if (!LIVE_STATES.includes(p.state)) { await deny('wallet.check', 'illegal_transition', p); return { valid: false, reason: 'not_active' }; }
      if (opts?.recordUse && p.state === 'INSTALL_REPORTED') { // first barcode use is the signal that makes a reported install ACTIVE
        const t = now(); const next = move(p, 'ACTIVE');
        try { await commit({ writes: [{ record: next, expected: expectOf(p) }], events: [stateEvent(next, 'INSTALL_REPORTED', 'ACTIVE', 'FIRST_USE', SYSTEM(p.tenantId), t)], audit: [audit('wallet.pass.activated', 'ok', 'ok', next, { actorId: 'system', from: 'INSTALL_REPORTED', to: 'ACTIVE' })] }); p = next; } catch { /* the check result does not depend on the promotion */ }
      }
      return { valid: true, templateId: p.templateId, state: p.state, expiresAt: p.expiresAt };
    },

    async get(passId, actor) { return view(await loadFor(passId, actor)); },

    async revocations(actor, afterSeq, pageLimit = WALLET_POLICY.maxRevocationPage) {
      if (!actorOk(actor) || actor.role === 'PATIENT' || !Number.isInteger(afterSeq) || afterSeq < 0) throw new WalletIssuanceError('WALLET_NOT_AUTHORIZED');
      try { return await store.listRevocations(actor.tenantId, afterSeq, Math.min(Math.max(1, pageLimit), WALLET_POLICY.maxRevocationPage)); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
    },

    async sweepExpired(max = WALLET_POLICY.maxSweepBatch) {
      let rows: readonly PassRecord[];
      try { rows = await store.listExpirable(now(), Math.min(max, WALLET_POLICY.maxSweepBatch)); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
      let n = 0;
      for (const p of rows) { try { await expireIfDue(p); n += 1; } catch { /* the next sweep retries */ } }
      return n;
    },

    async retryPendingVoids(max = WALLET_POLICY.maxSweepBatch) {
      let rows: readonly PassRecord[];
      try { rows = await store.listPendingVoids(Math.min(max, WALLET_POLICY.maxSweepBatch)); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
      let n = 0;
      for (const p of rows) { const after = await voidAtProvider(p, SYSTEM(p.tenantId), p.replacedByRef ?? undefined); if (after.providerVoid !== 'PENDING') n += 1; }
      return n;
    },

    async capabilityMatrix() {
      const out: Array<{ provider: string; capabilities: AdapterCapabilities; enabled: boolean }> = [];
      for (const a of adapters.values()) out.push({ provider: a.id, capabilities: a.describe(), enabled: (await walletOn()) && (await providerOn(a.id)) });
      return out;
    },
  };

  /** Revocation: the opaque reference joins the authoritative list in the SAME commit as the state change, and only then the provider is asked to void. Works with every kill switch off. */
  async function revokeLoaded(p: PassRecord, actor: WalletActor, reason: WalletRevokeReason): Promise<RevokeOutcome> {
    const t = now();
    if (!(WALLET_REVOKE_REASONS as readonly string[]).includes(reason)) throw new WalletIssuanceError('WALLET_INVALID_INPUT');
    if (!(p.createdBy === actor.actorId || (actor.role === 'PATIENT' ? true : actor.canRevokeAny === true) || actor.role === 'SYSTEM')) { await deny('wallet.denied', 'not_authorized', p, { actorId: actor.actorId }); throw new WalletIssuanceError('WALLET_NOT_AUTHORIZED'); }
    await limit(`revoke:${actor.tenantId}:${actor.actorId}`, RATE_LIMITS.revokePerActor, p, { tenantId: actor.tenantId, actorId: actor.actorId });
    let listed = false;
    try { listed = await store.isRevoked(p.tenantId, p.ref); } catch { throw new WalletIssuanceError('WALLET_STORE_ERROR'); }
    const entry: RevocationEntry = { ref: p.ref, tenantId: p.tenantId, passId: p.passId, revokedAt: t, reasonCode: reason };
    if (isWalletTerminalState(p.state)) { // idempotent: already ended; make sure the reference is on the list (belt and braces), nothing else changes
      if (!listed) await commit({ writes: [], revocations: [entry], events: [], audit: [audit('wallet.pass.revoked', 'ok', 'ok', p, { actorId: actor.actorId, from: p.state, to: p.state })] });
      const settled = p.state === 'REVOKED' || p.state === 'REPLACED' ? await voidAtProvider(p, actor, p.replacedByRef ?? undefined) : p;
      return { pass: view(settled), alreadyEnded: true, providerVoid: settled.providerVoid };
    }
    const wasOnProvider = p.state !== 'DRAFTED' && p.state !== 'AUTHORIZED' && p.distribution === 'wallet';
    const voidState: ProviderVoid = wasOnProvider ? 'PENDING' : 'NONE';
    const target: WalletPassState = p.state === 'DRAFTED' ? 'FAILED' : 'REVOKED'; // a draft has no reference in use: it is cancelled, the table has no DRAFTED -> REVOKED
    const next = move(p, target, { endedReason: target === 'FAILED' ? 'CANCELLED' : reason, providerVoid: voidState, artifact: null });
    await commit({
      writes: [{ record: next, expected: expectOf(p) }], revocations: [entry],
      events: [stateEvent(next, p.state, target, target === 'FAILED' ? 'CANCELLED' : 'REVOKED', actor, t), ...(target === 'REVOKED' ? [revokedEvent(next, reason, voidState === 'PENDING' ? 'PENDING' : 'DONE', actor, t)] : [])],
      audit: [audit(target === 'REVOKED' ? 'wallet.pass.revoked' : 'wallet.pass.failed', 'ok', target === 'REVOKED' ? 'ok' : 'cancelled', next, { actorId: actor.actorId, from: p.state, to: target })],
    });
    const finished = await voidAtProvider(next, actor);
    return { pass: view(finished), alreadyEnded: false, providerVoid: finished.providerVoid };
  }
  return svc;
}

