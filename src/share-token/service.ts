import { RATE_LIMITS, SHARE_POLICY, resolveBounds } from './config';
import {
  GRANT_ID_RE, GRANT_SECRET_RE, OPAQUE_ID_RE, SHARE_ID_RE, constantTimeEqualHex, defaultRandomBytes, keyedHash, newGrantId, newGrantSecret, newSecret, newShareId, normalizeSecret,
  type RandomBytes,
} from './secret';
import {
  ShareTokenError, type AuditEventName, type AuditReason, type AuditSink, type AuthorizedShare, type GrantRecord, type MintInput, type MintResult, type RateLimiter,
  type RecipientVerifier, type RedeemWire, type RevokeReason, type ShareActor, type ShareAuditEvent, type ShareAuthorizer, type ShareCategory, type ShareRecord, type ShareScope,
  type SharePreviewWire, type ShareStore, type VerifyWire,
} from './types';

export interface ShareTokenServiceConfig {
  readonly store: ShareStore;
  /** Server-side key for the keyed hashes (secret manager). At least 32 bytes. Never stored next to the data, never logged. */
  readonly pepper: Buffer | string;
  readonly authorizer: ShareAuthorizer;
  readonly audit: AuditSink;
  readonly limiter: RateLimiter;
  /** Required to mint anything with a recipient reference (every clinical share). */
  readonly verifier?: RecipientVerifier;
  readonly now?: () => number;
  readonly randomBytes?: RandomBytes;
  /** Kill switch `kuxf.secure_sharing`. Default: enabled. Off never blocks revoke. */
  readonly isEnabled?: () => boolean | Promise<boolean>;
}

/** Opaque, caller-derived key of the requester for rate limits (for example a keyed hash of the network address). The module never sees an address and never logs this value. */
export interface RequestContext { readonly subjectKey?: string }

const CATEGORIES: readonly ShareCategory[] = ['document', 'report', 'image', 'other'];
const SCOPES: readonly ShareScope[] = ['general', 'clinical'];

export interface ShareTokenService {
  mint(input: MintInput): Promise<MintResult>;
  preview(shareId: string, ctx?: RequestContext): Promise<SharePreviewWire>;
  redeem(shareId: string, code: string, ctx?: RequestContext): Promise<RedeemWire>;
  verify(challengeId: string, proof: string, ctx?: RequestContext): Promise<VerifyWire>;
  /** Called by the OWNING product service on every request that serves shared content. Null = not allowed (the reason goes to the audit only). */
  authorize(grantToken: string, ctx: { productKey: string; tenantId: string }): Promise<AuthorizedShare | null>;
  /** Always available (also with the kill switch off). One-way: there is no un-revoke. */
  revoke(shareId: string, actor: ShareActor): Promise<boolean>;
}

export function createShareTokenService(cfg: ShareTokenServiceConfig): ShareTokenService {
  const pepper = typeof cfg.pepper === 'string' ? Buffer.from(cfg.pepper, 'utf8') : cfg.pepper;
  if (!cfg.store || !cfg.authorizer || !cfg.audit || !cfg.limiter || !pepper || pepper.length < SHARE_POLICY.minPepperBytes) throw new ShareTokenError('SHARE_MISCONFIGURED');
  const now = cfg.now ?? Date.now;
  const rb = cfg.randomBytes ?? defaultRandomBytes;
  const enabled = async (): Promise<boolean> => { try { return cfg.isEnabled ? !!(await cfg.isEnabled()) : true; } catch { return false; } };
  const DUMMY_HASH = keyedHash(pepper, 'share', 'dummy-for-timing');

  const safeId = (v: unknown): string | null => (typeof v === 'string' && OPAQUE_ID_RE.test(v) ? v : null);
  /** Builds the closed audit event. Returns false when the sink failed (callers on a success path then fail closed). */
  const emit = async (event: AuditEventName, outcome: ShareAuditEvent['outcome'], reason: AuditReason, f: { share?: Pick<ShareRecord, 'shareId' | 'tenantId' | 'productKey' | 'scope' | 'accessCount' | 'maxAccesses' | 'failedAttempts'> | null; shareId?: string; tenantId?: string; actorId?: string; productKey?: string; scope?: ShareScope; ttlSeconds?: number } = {}): Promise<boolean> => {
    const sh = f.share ?? null;
    const e: ShareAuditEvent = {
      event, at: now(), outcome, reason,
      shareId: sh ? sh.shareId : typeof f.shareId === 'string' && SHARE_ID_RE.test(f.shareId) ? f.shareId : null,
      tenantId: safeId(sh?.tenantId ?? f.tenantId), actorId: safeId(f.actorId), productKey: safeId(sh?.productKey ?? f.productKey),
      scope: sh?.scope ?? (f.scope && SCOPES.includes(f.scope) ? f.scope : null),
      counts: sh ? { accessCount: sh.accessCount, maxAccesses: sh.maxAccesses, failedAttempts: sh.failedAttempts, ...(f.ttlSeconds !== undefined ? { ttlSeconds: f.ttlSeconds } : {}) } : f.ttlSeconds !== undefined ? { ttlSeconds: f.ttlSeconds } : {},
    };
    try { await cfg.audit.record(e); return true; } catch { return false; }
  };
  const subject = (ctx?: RequestContext): string => safeId(ctx?.subjectKey) ?? 'anonymous';
  const retrySeconds = (ms: number): number => Math.max(1, Math.ceil(ms / 1000));
  const state = (s: ShareRecord, t: number): 'ok' | 'revoked' | 'expired' | 'access_limit_reached' => (s.revokedAt !== null ? 'revoked' : t >= s.expiresAt ? 'expired' : s.accessCount >= s.maxAccesses ? 'access_limit_reached' : 'ok');
  const loadShare = async (id: string): Promise<ShareRecord | null | 'error'> => { if (!SHARE_ID_RE.test(id)) return null; try { return await cfg.store.getShare(id); } catch { return 'error'; } };

  const lock = async (s: ShareRecord): Promise<void> => {
    try { const r = await cfg.store.revokeShare(s.shareId, s.tenantId, now(), 'locked'); await emit('share.locked', 'denied', 'locked', { share: r ?? s }); } catch { /* the next attempt retries; the share stays unusable after the limit anyway */ }
  };
  const failAttempt = async (s: ShareRecord): Promise<void> => {
    try { const n = await cfg.store.recordFailedAttempt(s.shareId); if (n >= SHARE_POLICY.maxFailedCodeAttempts) await lock({ ...s, failedAttempts: n }); } catch { /* counted on the next attempt */ }
  };
  const newActiveGrant = async (s: ShareRecord, t: number): Promise<{ token: string; expiresAt: number }> => {
    const grantId = newGrantId(rb); const secret = newGrantSecret(rb);
    const expiresAt = Math.min(t + SHARE_POLICY.grantTtlSeconds * 1000, s.expiresAt);
    const g: GrantRecord = { grantId, shareId: s.shareId, tenantId: s.tenantId, status: 'active', grantHash: keyedHash(pepper, 'grant', secret), createdAt: t, expiresAt, verifyAttempts: 0 };
    await cfg.store.insertGrant(g);
    return { token: `${grantId}.${secret}`, expiresAt };
  };

  return {
    async mint(input: MintInput): Promise<MintResult> {
      const t = now();
      const fields = { tenantId: input?.actor?.tenantId, actorId: input?.actor?.actorId, productKey: input?.productKey, scope: input?.scope };
      if (!(await enabled())) { await emit('share.disabled', 'denied', 'kill_switch', fields); throw new ShareTokenError('SHARE_DISABLED'); }
      const ok = input && input.actor && safeId(input.actor.tenantId) && safeId(input.actor.actorId) && safeId(input.productKey) && safeId(input.resourceRef) && CATEGORIES.includes(input.category) && SCOPES.includes(input.scope)
        && (input.recipientRef === undefined || safeId(input.recipientRef));
      if (!ok) { await emit('share.mint_denied', 'denied', 'invalid_input', fields); throw new ShareTokenError('SHARE_INVALID_INPUT'); }
      if (input.scope === 'clinical' && !input.recipientRef) { await emit('share.mint_denied', 'denied', 'recipient_required', fields); throw new ShareTokenError('SHARE_RECIPIENT_REQUIRED'); }
      const requiresVerification = input.recipientRef !== undefined;
      if (requiresVerification && !cfg.verifier) { await emit('share.mint_denied', 'denied', 'verification_unavailable', fields); throw new ShareTokenError('SHARE_MISCONFIGURED'); }
      let b: { ttlSeconds: number; maxAccesses: number };
      try { b = resolveBounds(input.scope, input.ttlSeconds, input.maxAccesses); } catch (e) {
        await emit('share.mint_denied', 'denied', (e as ShareTokenError).code === 'SHARE_TTL_OUT_OF_BOUNDS' ? 'ttl_out_of_bounds' : 'access_limit_out_of_bounds', fields); throw e;
      }
      const rl = await cfg.limiter.hit(`mint:${input.actor.tenantId}:${input.actor.actorId}`, RATE_LIMITS.mintPerActor.limit, RATE_LIMITS.mintPerActor.windowMs);
      if (!rl.allowed) { await emit('share.rate_limited', 'denied', 'rate_limited', fields); throw new ShareTokenError('SHARE_RATE_LIMITED'); }
      let allowed = false;
      try { allowed = !!(await cfg.authorizer.canShare({ actor: input.actor, productKey: input.productKey, resourceRef: input.resourceRef, scope: input.scope })); } catch { allowed = false; }
      if (!allowed) { await emit('share.mint_denied', 'denied', 'not_authorized', fields); throw new ShareTokenError('SHARE_NOT_AUTHORIZED'); }
      const shareId = newShareId(rb); const secret = newSecret(rb);
      const rec: ShareRecord = {
        shareId, tenantId: input.actor.tenantId, productKey: input.productKey, createdBy: input.actor.actorId, scope: input.scope, category: input.category, resourceRef: input.resourceRef,
        recipientRef: input.recipientRef ?? null, secretHash: keyedHash(pepper, 'share', secret), requiresRecipientVerification: requiresVerification, createdAt: t,
        expiresAt: t + b.ttlSeconds * 1000, maxAccesses: b.maxAccesses, accessCount: 0, failedAttempts: 0, revokedAt: null, revokedReason: null,
      };
      try { await cfg.store.insertShare(rec); } catch { await emit('share.mint_denied', 'error', 'store_error', fields); throw new ShareTokenError('SHARE_STORE_ERROR'); }
      if (!(await emit('share.minted', 'ok', 'ok', { share: rec, actorId: input.actor.actorId, ttlSeconds: b.ttlSeconds }))) {
        try { await cfg.store.revokeShare(shareId, rec.tenantId, t, 'admin'); } catch { /* the share was never returned; it expires by itself */ }
        throw new ShareTokenError('SHARE_STORE_ERROR');
      }
      return { shareId, secret, expiresAt: rec.expiresAt, maxAccesses: b.maxAccesses, requiresRecipientVerification: requiresVerification };
    },

    async preview(shareId: string, ctx?: RequestContext): Promise<SharePreviewWire> {
      if (!(await enabled())) return { v: 1, state: 'unavailable' };
      const rl = await cfg.limiter.hit(`preview:${subject(ctx)}`, RATE_LIMITS.preview.limit, RATE_LIMITS.preview.windowMs);
      if (!rl.allowed) { await emit('share.rate_limited', 'denied', 'rate_limited'); return { v: 1, state: 'rate_limited', retryAfterSeconds: retrySeconds(rl.retryAfterMs) }; }
      const s = await loadShare(typeof shareId === 'string' ? shareId : '');
      if (s === 'error' || s === null || state(s, now()) !== 'ok') { await emit('share.preview', 'denied', 'unavailable'); return { v: 1, state: 'unavailable' }; }
      await emit('share.preview', 'ok', 'ok', { share: s });
      return { v: 1, state: 'available', category: s.category, clinical: s.scope === 'clinical', requiresCode: true, requiresVerification: s.requiresRecipientVerification, expiresAt: s.expiresAt };
    },

    async redeem(shareId: string, code: string, ctx?: RequestContext): Promise<RedeemWire> {
      if (!(await enabled())) { await emit('share.disabled', 'denied', 'kill_switch'); return { v: 1, status: 'disabled' }; }
      const id = typeof shareId === 'string' ? shareId : '';
      const lims = [await cfg.limiter.hit(`redeem-subject:${subject(ctx)}`, RATE_LIMITS.redeemPerSubject.limit, RATE_LIMITS.redeemPerSubject.windowMs)];
      if (SHARE_ID_RE.test(id)) lims.push(await cfg.limiter.hit(`redeem-share:${id}`, RATE_LIMITS.redeemPerShare.limit, RATE_LIMITS.redeemPerShare.windowMs));
      const blocked = lims.find((l) => !l.allowed);
      if (blocked) { await emit('share.rate_limited', 'denied', 'rate_limited', { shareId: id }); return { v: 1, status: 'rate_limited', retryAfterSeconds: retrySeconds(blocked.retryAfterMs) }; }
      const s = await loadShare(id);
      const normalized = normalizeSecret(code);
      // The same work for every outcome: hash the given value and compare it in constant time with the stored hash (or a dummy for an unknown share).
      const given = keyedHash(pepper, 'share', normalized ?? 'invalid-format');
      const match = constantTimeEqualHex(given, s && s !== 'error' ? s.secretHash : DUMMY_HASH) && normalized !== null && s !== null && s !== 'error';
      if (s === 'error') { await emit('share.redeem', 'error', 'store_error', { shareId: id }); return { v: 1, status: 'denied' }; }
      if (s === null) { await emit('share.redeem', 'denied', 'not_found'); return { v: 1, status: 'denied' }; }
      const t = now(); const st = state(s, t);
      if (st !== 'ok') { await emit('share.redeem', 'denied', st, { share: s }); return { v: 1, status: 'denied' }; }
      if (!match) { await failAttempt(s); await emit('share.redeem', 'denied', 'wrong_code', { share: s }); return { v: 1, status: 'denied' }; }
      try {
        if (s.requiresRecipientVerification) {
          if (!cfg.verifier || !s.recipientRef) { await emit('share.redeem', 'denied', 'verification_unavailable', { share: s }); return { v: 1, status: 'denied' }; }
          const grantId = newGrantId(rb);
          await cfg.store.insertGrant({ grantId, shareId: s.shareId, tenantId: s.tenantId, status: 'pending_verification', grantHash: null, createdAt: t, expiresAt: Math.min(t + SHARE_POLICY.verifyWindowSeconds * 1000, s.expiresAt), verifyAttempts: 0 });
          try { await cfg.verifier.start({ shareId: s.shareId, tenantId: s.tenantId, recipientRef: s.recipientRef, challengeId: grantId }); } catch { await emit('share.verify_started', 'error', 'verification_unavailable', { share: s }); return { v: 1, status: 'denied' }; }
          await emit('share.verify_started', 'ok', 'ok', { share: s });
          return { v: 1, status: 'verification_required', challengeId: grantId };
        }
        const n = await cfg.store.tryConsumeAccess(s.shareId, t);
        if (n === null) { await emit('share.redeem', 'denied', 'access_limit_reached', { share: s }); return { v: 1, status: 'denied' }; }
        const g = await newActiveGrant(s, t);
        if (!(await emit('share.granted', 'ok', 'ok', { share: { ...s, accessCount: n } }))) return { v: 1, status: 'denied' };
        return { v: 1, status: 'granted', grant: g.token, expiresAt: g.expiresAt };
      } catch { await emit('share.redeem', 'error', 'store_error', { share: s }); return { v: 1, status: 'denied' }; }
    },

    async verify(challengeId: string, proof: string, ctx?: RequestContext): Promise<VerifyWire> {
      if (!(await enabled())) { await emit('share.disabled', 'denied', 'kill_switch'); return { v: 1, status: 'disabled' }; }
      const cid = typeof challengeId === 'string' ? challengeId : '';
      if (!GRANT_ID_RE.test(cid) || typeof proof !== 'string' || proof.length === 0 || proof.length > 256) { await emit('share.verify', 'denied', 'invalid_input'); return { v: 1, status: 'denied' }; }
      const rl = await cfg.limiter.hit(`verify:${cid}`, RATE_LIMITS.verifyPerChallenge.limit, RATE_LIMITS.verifyPerChallenge.windowMs);
      const rs = await cfg.limiter.hit(`verify-subject:${subject(ctx)}`, RATE_LIMITS.redeemPerSubject.limit, RATE_LIMITS.redeemPerSubject.windowMs);
      if (!rl.allowed || !rs.allowed) { await emit('share.rate_limited', 'denied', 'rate_limited'); return { v: 1, status: 'rate_limited', retryAfterSeconds: retrySeconds(Math.max(rl.retryAfterMs, rs.retryAfterMs)) }; }
      try {
        const g = await cfg.store.getGrant(cid);
        const t = now();
        if (!g || g.status !== 'pending_verification' || t >= g.expiresAt) { await emit('share.verify', 'denied', g ? 'expired' : 'not_found', { shareId: g?.shareId, tenantId: g?.tenantId }); return { v: 1, status: 'denied' }; }
        const s = await loadShare(g.shareId);
        if (!s || s === 'error' || s.tenantId !== g.tenantId || state(s, t) !== 'ok' || !s.recipientRef || !cfg.verifier) { await emit('share.verify', 'denied', s && s !== 'error' ? (state(s, t) === 'ok' ? 'verification_unavailable' : state(s, t) as AuditReason) : 'not_found', { shareId: g.shareId, tenantId: g.tenantId }); return { v: 1, status: 'denied' }; }
        const attempts = await cfg.store.recordVerifyAttempt(cid);
        if (attempts > SHARE_POLICY.maxVerifyAttempts) { await emit('share.verify', 'denied', 'rate_limited', { share: s }); return { v: 1, status: 'denied' }; }
        let good = false;
        try { good = (await cfg.verifier.check({ shareId: s.shareId, tenantId: s.tenantId, recipientRef: s.recipientRef, challengeId: cid, proof })) === true; } catch { await emit('share.verify', 'error', 'verification_unavailable', { share: s }); return { v: 1, status: 'denied' }; }
        if (!good) { await failAttempt(s); await emit('share.verify', 'denied', 'verification_failed', { share: s }); return { v: 1, status: 'denied' }; }
        const n = await cfg.store.tryConsumeAccess(s.shareId, t);
        if (n === null) { await emit('share.verify', 'denied', 'access_limit_reached', { share: s }); return { v: 1, status: 'denied' }; }
        const secret = newGrantSecret(rb); const expiresAt = Math.min(t + SHARE_POLICY.grantTtlSeconds * 1000, s.expiresAt);
        if (!(await cfg.store.activateGrant(cid, keyedHash(pepper, 'grant', secret), expiresAt))) { await emit('share.verify', 'denied', 'expired', { share: s }); return { v: 1, status: 'denied' }; }
        if (!(await emit('share.granted', 'ok', 'ok', { share: { ...s, accessCount: n } }))) return { v: 1, status: 'denied' };
        return { v: 1, status: 'granted', grant: `${cid}.${secret}`, expiresAt };
      } catch { await emit('share.verify', 'error', 'store_error'); return { v: 1, status: 'denied' }; }
    },

    async authorize(grantToken: string, ctx: { productKey: string; tenantId: string }): Promise<AuthorizedShare | null> {
      if (!(await enabled())) { await emit('share.authorize', 'denied', 'kill_switch', { tenantId: ctx?.tenantId, productKey: ctx?.productKey }); return null; }
      const dot = typeof grantToken === 'string' ? grantToken.indexOf('.') : -1;
      const cid = dot > 0 ? grantToken.slice(0, dot) : ''; const secret = dot > 0 ? grantToken.slice(dot + 1) : '';
      const formatOk = GRANT_ID_RE.test(cid) && GRANT_SECRET_RE.test(secret) && safeId(ctx?.productKey) !== null && safeId(ctx?.tenantId) !== null;
      try {
        const g = formatOk ? await cfg.store.getGrant(cid) : null;
        const given = keyedHash(pepper, 'grant', formatOk ? secret : 'invalid-format');
        const match = constantTimeEqualHex(given, g?.grantHash ?? DUMMY_HASH) && g !== null && g.grantHash !== null;
        const fail = async (reason: AuditReason, share?: ShareRecord | null): Promise<null> => { await emit('share.authorize', 'denied', reason, { share: share ?? null, tenantId: ctx?.tenantId, productKey: ctx?.productKey }); return null; };
        if (!g || !match || g.status !== 'active') return fail(g ? 'unavailable' : 'not_found');
        const t = now();
        if (t >= g.expiresAt) return fail('expired');
        const s = await loadShare(g.shareId);
        if (!s || s === 'error') return fail('not_found');
        // Read on every call: a revoke is effective at the next request, there is no cache.
        if (s.revokedAt !== null) return fail('revoked', s);
        if (t >= s.expiresAt) return fail('expired', s);
        if (s.tenantId !== ctx.tenantId) return fail('tenant_mismatch', s);
        if (s.productKey !== ctx.productKey) return fail('product_mismatch', s);
        if (!(await emit('share.authorize', 'ok', 'ok', { share: s }))) return null;
        return { shareId: s.shareId, tenantId: s.tenantId, productKey: s.productKey, scope: s.scope, category: s.category, resourceRef: s.resourceRef, expiresAt: Math.min(g.expiresAt, s.expiresAt) };
      } catch { await emit('share.authorize', 'error', 'store_error', { tenantId: ctx?.tenantId, productKey: ctx?.productKey }); return null; }
    },

    async revoke(shareId: string, actor: ShareActor): Promise<boolean> {
      const f = { shareId, tenantId: actor?.tenantId, actorId: actor?.actorId };
      if (!actor || !safeId(actor.tenantId) || !safeId(actor.actorId) || typeof shareId !== 'string' || !SHARE_ID_RE.test(shareId)) { await emit('share.revoke_denied', 'denied', 'invalid_input', f); return false; }
      try {
        const s = await cfg.store.getShare(shareId);
        if (!s || s.tenantId !== actor.tenantId) { await emit('share.revoke_denied', 'denied', 'not_found', f); return false; }
        if (!(actor.actorId === s.createdBy || actor.canRevokeAny === true)) { await emit('share.revoke_denied', 'denied', 'not_authorized', { share: s, actorId: actor.actorId }); return false; }
        const reason: RevokeReason = actor.actorId === s.createdBy ? 'sender' : 'admin';
        const r = await cfg.store.revokeShare(shareId, actor.tenantId, now(), reason);
        await emit('share.revoked', 'ok', 'ok', { share: r ?? s, actorId: actor.actorId });
        return true;
      } catch { await emit('share.revoke_denied', 'error', 'store_error', f); return false; }
    },
  };
}

