import { randomUUID } from 'node:crypto';
import type { ProductAdapter } from './adapter';
import { supports } from './adapter';
import { authorizeOperation, deriveTrustedContext, rejectClientAuthority, defaultPolicy, type AuthenticatedSession, type PolicyPort } from './context';
import { PassportSdkError } from './errors';
import { MemoryIdempotencyStore, withIdempotency, type IdempotencyStore } from './idempotency';
import { DEPRECATED_REQUEST_FIELDS, SUPPORTED_CONTRACT_VERSIONS } from './version';
import { OPERATIONS, type OperationId } from './operations';
import { validate } from './schema';
import { SDK_EVENTS } from './events';

export interface AuditRecord { at: number; requestId: string; op: OperationId; audit: string; actorId: string; orgRef: string; branchRef: string | null; persona: string; subjectRef?: string; outcome: 'OK' | 'DENIED' | 'ERROR'; errorCode?: string }
export interface AuditSink { record(r: AuditRecord): void }
export interface EventPublisher { emit(e: { type: string; orgRef: string; correlationId: string; data: Record<string, unknown> }): void }
export interface SdkRequest { op: OperationId; contractVersion?: string; idempotencyKey?: string; session: AuthenticatedSession | null; body: Record<string, unknown>; requestId?: string }
export interface SdkServerOptions { adapter: ProductAdapter; policy?: PolicyPort; audit: AuditSink; events?: EventPublisher; idempotency?: IdempotencyStore; now?: () => number }

/** Backend library: the single pipeline a product embeds. Order matters: contract, authority, capability, shape, policy, idempotency, handler, audit, event. */
export class PassportSdkServer {
  readonly idempotency: IdempotencyStore;
  constructor(private readonly o: SdkServerOptions) { this.idempotency = o.idempotency ?? new MemoryIdempotencyStore(); }

  async handle(req: SdkRequest): Promise<Record<string, unknown>> {
    const requestId = req.requestId ?? randomUUID(); const now = (this.o.now ?? Date.now)();
    const def = OPERATIONS[req.op]; let ctx: ReturnType<typeof deriveTrustedContext> | undefined; let subjectRef: string | undefined;
    try {
      if (!def) throw new PassportSdkError('NOT_FOUND');
      if (!req.contractVersion || !SUPPORTED_CONTRACT_VERSIONS.includes(req.contractVersion) || !this.o.adapter.contractVersions.includes(req.contractVersion)) throw new PassportSdkError('UNSUPPORTED_CONTRACT_VERSION', { details: { supported: SUPPORTED_CONTRACT_VERSIONS } });
      ctx = deriveTrustedContext(req.session, now);
      rejectClientAuthority(req.body);
      if (!supports(this.o.adapter, req.op)) throw new PassportSdkError('UNSUPPORTED_BY_PRODUCT', { details: { product: this.o.adapter.product, capability: req.op } });
      const body = upgradeLegacy(req.op, req.body);
      const v = validate(def.request, body);
      if (v.length) throw new PassportSdkError('VALIDATION_FAILED', { details: v });
      subjectRef = typeof body.subjectRef === 'string' ? body.subjectRef : undefined;
      authorizeOperation(ctx, req.op, subjectRef, this.o.policy ?? defaultPolicy, body);
      const handler = this.o.adapter.handlers[req.op];
      if (!handler) throw new PassportSdkError('INTERNAL', { message: 'Declared capability has no handler' });
      const c = ctx;
      const out = await withIdempotency(this.idempotency, { orgRef: c.orgRef, op: req.op, key: req.idempotencyKey, body, required: def.idempotency === 'required' }, async () => {
        const r = await handler(c, body);
        for (const t of def.emits) this.o.events?.emit({ type: t, orgRef: c.orgRef, correlationId: requestId, data: { subjectRef: subjectRef ?? (r.subjectRef as string | undefined) ?? 'n/a', ...eventData(t, r, body, c.orgRef) } });
        return r;
      });
      this.audit(def.audit, req, ctx, subjectRef, 'OK', requestId, now);
      return out;
    } catch (e) {
      const err = e instanceof PassportSdkError ? e : new PassportSdkError('INTERNAL', { requestId });
      if (ctx) this.audit(def?.audit ?? 'passport.sdk.unknown', req, ctx, subjectRef, err.code === 'FORBIDDEN' || err.code.startsWith('CONSENT') ? 'DENIED' : 'ERROR', requestId, now, err.code);
      throw new PassportSdkError(err.code, { message: err.message, requestId, details: err.details });
    }
  }
  private audit(audit: string, req: SdkRequest, ctx: NonNullable<ReturnType<typeof deriveTrustedContext>>, subjectRef: string | undefined, outcome: AuditRecord['outcome'], requestId: string, at: number, errorCode?: string) {
    // Audit never carries request values: ids, codes and the derived actor only.
    this.o.audit.record({ at, requestId, op: req.op, audit, actorId: ctx.actorId, orgRef: ctx.orgRef, branchRef: ctx.branchRef, persona: ctx.persona, subjectRef, outcome, errorCode });
  }
}
/** Build exactly the minimal payload of the event contract from the result and the validated request (ids and codes only). */
function eventData(type: string, r: Record<string, unknown>, body: Record<string, unknown>, orgRef: string): Record<string, unknown> {
  const def = SDK_EVENTS[type]; const out: Record<string, unknown> = {};
  for (const k of Object.keys(def?.payload ?? {})) {
    const v = k === 'orgRef' ? orgRef : k === 'outcome' ? r.status : k === 'localRef' ? (r.id ?? body.localRecordNo) : r[k] ?? body[k] ?? (k.endsWith('Id') ? r.id : undefined);
    if (typeof v === 'string') out[k] = v;
  }
  return out;
}
/** Previous consumers: map deprecated field names to the current shape (additive evolution). */
export function upgradeLegacy(op: OperationId, body: Record<string, unknown>): Record<string, unknown> {
  const map = DEPRECATED_REQUEST_FIELDS[op]; if (!map) return body;
  const out = { ...body };
  for (const [oldK, path] of Object.entries(map)) {
    if (!(oldK in out)) continue;
    const val = out[oldK]; delete out[oldK];
    const parts = path.split('.'); let cur = out as Record<string, unknown>;
    for (let i = 0; i < parts.length - 1; i++) { cur[parts[i]] = { ...((cur[parts[i]] as object) ?? {}) }; cur = cur[parts[i]] as Record<string, unknown>; }
    if (cur[parts[parts.length - 1]] === undefined) cur[parts[parts.length - 1]] = val;
  }
  return out;
}
