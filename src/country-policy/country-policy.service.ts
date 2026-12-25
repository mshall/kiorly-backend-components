import { randomUUID } from 'node:crypto';
import { canonicalJson, isOpaqueRef, verifyAuditChain } from './country-policy-audit';
import type { ActivationWindow, EventName, ParamEventName, WindowEventName, PolicyCore, PolicyEvaluation, PolicySet, PolicyState, Registry, Role, TransitionRequest, ValidatorKind, VersionBundle } from './country-policy-core.port';
import type { SqlDb, SqlTx } from './country-policy-db';
import { appendAudit, insertEvents, lastAuditAt, loadActivations, loadSets, lockKey, readAudit, TS } from './country-policy-store';
import { CountryPolicyError, denyAllAuthorizer, type PolicyAction, type PolicyActionContext, type PolicyActor, type PolicyAuthorizer } from './country-policy-types';

export interface CountryPolicyServiceOptions {
  db: SqlDb;
  /** The shared pure core (`loadPolicyCore()`); never re-implemented here. */
  core: PolicyCore;
  /** One registry per domain (data only: countries, parameter keys and kinds, operations). */
  registries: Readonly<Record<string, Registry>>;
  authorizer?: PolicyAuthorizer;
  clock?: () => Date;
  /** Tests only: accept evidence references that start with TEST-ONLY. Default false. */
  allowTestEvidence?: boolean;
}

export interface CreateDraftInput { domain: string; country: string; legalEntityId?: string; productCode?: string; providerClass?: string; effectiveFrom: string; effectiveTo?: string; reviewDueAt: string; values?: Readonly<Record<string, unknown>>; supersedesId?: string; idempotencyKey?: string }
export interface CloseWindowInput { /** ISO-8601 UTC. Not before now and strictly earlier than the version's current end. Stored normalised to milliseconds. */ closesAt: string; ticketNo: string; reasonCode: string; reasonText?: string }
export interface RecordValidationInput { keys: readonly string[]; validatorKind: ValidatorKind; validatorRef: string; validFrom: string; validUntil?: string; documentRefs: readonly string[]; outcome?: 'VALIDATED' | 'REJECTED' }
export interface VersionView {
  id: string; setId: string; domain: string; country: string; legalEntityId?: string; productCode?: string; providerClass?: string; versionNo: number; supersedesId?: string;
  state: PolicyState; loggedState: PolicyState; effectiveFrom: string; effectiveTo?: string; /** The end that counts: `effectiveTo` shortened by any CLOSE_WINDOW (core `windowEnd`). */ windowEnd?: string; reviewDueAt: string; makerId: string; asOf: string;
  parameters: { key: string; kind: string; value: unknown | null; suspended: boolean; validated: boolean }[];
  records: { id: string; keys: readonly string[]; validatorKind: ValidatorKind; outcome: string; valid: boolean; revoked: boolean }[];
}
export type ActionKind = 'RESUME_VERSION' | 'RESUME_PARAMETER' | 'ACTIVATE_OPERATION';
export interface SweepResult { activated: string[]; superseded: string[]; expired: string[]; suspended: string[]; lapsed: string[]; reviewOverdue: string[]; activationsClosed: string[] }

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;
const isIso = (s: unknown): s is string => typeof s === 'string' && ISO.test(s) && !Number.isNaN(Date.parse(s));
const ms = (s: string): number => Date.parse(s);
const ACTION_FOR: Record<ActionKind, PolicyAction> = { RESUME_VERSION: 'policy.resume', RESUME_PARAMETER: 'parameter.resume', ACTIVATE_OPERATION: 'operation.activate' };

export class CountryPolicyService {
  private readonly db: SqlDb; private readonly core: PolicyCore; private readonly registries: Readonly<Record<string, Registry>>;
  private readonly authorizer: PolicyAuthorizer; private readonly clock: () => Date; private readonly allowTest: boolean;
  constructor(o: CountryPolicyServiceOptions) {
    this.db = o.db; this.core = o.core; this.registries = o.registries; this.authorizer = o.authorizer ?? denyAllAuthorizer; this.clock = o.clock ?? (() => new Date()); this.allowTest = o.allowTestEvidence === true;
  }

  // ------------------------------------------------------------------------------------------------------------- guards
  private reg(domain: string): Registry { const r = this.registries[domain]; if (!r) throw new CountryPolicyError('DOMAIN_UNKNOWN', domain); return r; }
  private nowIso(): string { return this.clock().toISOString(); }

  /** RBAC plus the rules that never depend on RBAC: agents never hold human roles, SYSTEM only acts as SYSTEM, tenant scope of the actor. */
  private async authorize(actor: PolicyActor, action: PolicyAction, ctx: PolicyActionContext, role?: Role): Promise<void> {
    if (!actor?.id) throw new CountryPolicyError('FORBIDDEN', 'actor required');
    if (role === 'SYSTEM' ? actor.kind !== 'SYSTEM' : role !== undefined && actor.kind !== 'HUMAN') throw new CountryPolicyError('AGENT_NOT_ALLOWED', `${actor.kind} cannot act as ${role}`);
    if (actor.countries && ctx.country && !actor.countries.includes(ctx.country)) throw new CountryPolicyError('FORBIDDEN', 'country outside the actor scope');
    if (actor.legalEntityIds && ctx.legalEntityId && !actor.legalEntityIds.includes(ctx.legalEntityId)) throw new CountryPolicyError('FORBIDDEN', 'legal entity outside the actor scope');
    if (!(await this.authorizer.can(actor, action, ctx))) throw new CountryPolicyError('FORBIDDEN', action);
  }

  private async versionSet(tx: SqlTx, versionId: string): Promise<{ setId: string }> {
    const r = (await tx.query<{ setId: string }>(`SELECT "setId" FROM "CountryPolicyVersion" WHERE "id" = $1`, [versionId]))[0];
    if (!r) throw new CountryPolicyError('NOT_FOUND', `version ${versionId}`);
    return r;
  }
  /** Lock the set chain, then read the whole set (the lock serialises every writer of this set). */
  private async lockLoad(tx: SqlTx, versionId: string): Promise<{ set: PolicySet; b: VersionBundle; reg: Registry; others: VersionBundle[] }> {
    const { setId } = await this.versionSet(tx, versionId);
    await lockKey(tx, `SET:${setId}`);
    const set = (await loadSets(tx, { setIds: [setId] }))[0]!;
    const b = set.versions.find((v) => v.version.id === versionId)!;
    return { set, b, reg: this.reg(set.domain), others: set.versions.filter((v) => v.version.id !== versionId) };
  }
  private ctxOf(set: PolicySet, versionId?: string): PolicyActionContext { return { domain: set.domain, country: set.country, legalEntityId: set.legalEntityId ?? null, productCode: set.productCode ?? null, ...(versionId ? { versionId } : {}) }; }
  private at(b: VersionBundle | undefined): string {
    const now = this.nowIso(); const last = b?.events[b.events.length - 1]?.at; return last && ms(last) > ms(now) ? last : now; // never backwards (clock skew between nodes)
  }

  private fail(code: string, extra?: Partial<{ message: string }>): never {
    const same = code === 'SAME_PERSON' || code === 'SECOND_APPROVER_REQUIRED';
    throw new CountryPolicyError(same ? 'SAME_PERSON' : 'GUARD_FAILED', extra?.message ?? code, code);
  }

  /** One core transition: authorise, ask the core, persist the events, audit. Everything in the caller's transaction. */
  private async run(tx: SqlTx, loaded: { set: PolicySet; b: VersionBundle; reg: Registry; others: VersionBundle[] }, actor: PolicyActor, event: EventName | ParamEventName | WindowEventName, role: Role, action: PolicyAction | null,
    x: Partial<TransitionRequest> & { auditDetail?: unknown; reasonText?: string } = {}): Promise<VersionBundle> {
    const { set, b, reg } = loaded;
    if (action) await this.authorize(actor, action, this.ctxOf(set, b.version.id), role);
    else if (role === 'SYSTEM') await this.authorize(actor, 'policy.sweep', this.ctxOf(set, b.version.id), 'SYSTEM');
    const { auditDetail, reasonText, ...req } = x;
    const r = this.core.transition(reg, b, { event, actorId: actor.id, role, now: this.at(b), mfaFresh: actor.mfaFresh === true, others: loaded.others, ...req } as TransitionRequest);
    if (!r.ok) this.fail(r.code);
    await insertEvents(tx, b.version.id, r.events);
    await appendAudit(tx, `SET:${set.setId}`, { subjectType: 'VERSION', subjectId: b.version.id, event, actorId: actor.id, actorRole: actor.role, reasonCode: x.reasonCode ?? event, ...(reasonText ? { reasonText } : {}), at: r.events[0]!.at, detail: { from: r.events[0]!.from, to: r.events[r.events.length - 1]!.to, ...(auditDetail ? { x: auditDetail } : {}) } });
    return { ...b, events: [...b.events, ...r.events] };
  }

  // ------------------------------------------------------------------------------------------------------------- drafts
  async createDraft(actor: PolicyActor, i: CreateDraftInput): Promise<VersionView> {
    const reg = this.reg(i.domain);
    await this.authorize(actor, 'policy.propose', { domain: i.domain, country: i.country, legalEntityId: i.legalEntityId ?? null, productCode: i.productCode ?? null }, 'AUTHOR');
    if (!reg.countries.includes(i.country)) throw new CountryPolicyError('COUNTRY_UNKNOWN', i.country);
    if (![i.effectiveFrom, i.reviewDueAt].every(isIso) || (i.effectiveTo !== undefined && !isIso(i.effectiveTo))) throw new CountryPolicyError('VALUE_INVALID', 'dates must be ISO-8601 UTC');
    for (const [k, v] of Object.entries(i.values ?? {})) this.checkValue(reg, k, v);
    const fp = canonicalJson([i.domain, i.country, i.legalEntityId ?? null, i.productCode ?? null, i.providerClass ?? null, i.effectiveFrom, i.effectiveTo ?? null, i.reviewDueAt, i.values ?? {}, i.supersedesId ?? null]);
    const id = await this.db.transaction(async (tx) => {
      const scope = [i.domain, i.country, i.legalEntityId ?? '', i.productCode ?? '', i.providerClass ?? ''];
      await lockKey(tx, `SETSCOPE:${scope.join('|')}`);
      if (i.idempotencyKey) {
        const ex = (await tx.query<{ id: string; setId: string }>(`SELECT "id","setId" FROM "CountryPolicyVersion" WHERE "idempotencyKey" = $1`, [i.idempotencyKey]))[0];
        if (ex) {
          const a = (await tx.query<{ detail: { fp?: string } }>(`SELECT "detail" FROM "CountryPolicyAudit" WHERE "chainKey" = $1 AND "subjectId" = $2 AND "event" = 'CREATE_DRAFT'`, [`SET:${ex.setId}`, ex.id]))[0];
          if (a?.detail?.fp !== fp) throw new CountryPolicyError('IDEMPOTENCY_CONFLICT', 'same key, different request');
          return ex.id;
        }
      }
      let setId = (await tx.query<{ id: string }>(`SELECT "id" FROM "CountryPolicySet" WHERE "domain"=$1 AND "countryCode"=$2 AND COALESCE("legalEntityId",'')=$3 AND COALESCE("productCode",'')=$4 AND COALESCE("providerClass",'')=$5`, scope))[0]?.id;
      const now = this.nowIso();
      if (!setId) {
        setId = randomUUID();
        await tx.query(`INSERT INTO "CountryPolicySet" ("id","domain","countryCode","legalEntityId","productCode","providerClass","createdBy","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7,$8::timestamptz)`,
          [setId, i.domain, i.country, i.legalEntityId ?? null, i.productCode ?? null, i.providerClass ?? null, actor.id, now]);
      }
      await lockKey(tx, `SET:${setId}`);
      if (i.supersedesId) {
        const p = (await tx.query<{ setId: string }>(`SELECT "setId" FROM "CountryPolicyVersion" WHERE "id" = $1`, [i.supersedesId]))[0];
        if (!p || p.setId !== setId) throw new CountryPolicyError('VALUE_INVALID', 'supersedesId must name a version of the same set');
      }
      const no = ((await tx.query<{ n: number }>(`SELECT COALESCE(MAX("versionNo"),0) AS "n" FROM "CountryPolicyVersion" WHERE "setId" = $1`, [setId]))[0]?.n ?? 0) + 1;
      const vid = randomUUID();
      const params = Object.keys(reg.parameters).map((k) => ({ key: k, value: i.values && k in i.values ? (i.values[k] ?? null) : null }));
      const hash = this.core.contentHash({ id: vid, setId, versionNo: no, country: i.country, effectiveFrom: i.effectiveFrom, ...(i.effectiveTo ? { effectiveTo: i.effectiveTo } : {}), reviewDueAt: i.reviewDueAt, params, makerId: actor.id });
      await tx.query(`INSERT INTO "CountryPolicyVersion" ("id","setId","versionNo","supersedesId","effectiveFrom","effectiveTo","reviewDueAt","contentHash","makerId","idempotencyKey","createdAt") VALUES ($1,$2,$3,$4,$5::timestamptz,$6::timestamptz,$7::timestamptz,$8,$9,$10,$11::timestamptz)`,
        [vid, setId, no, i.supersedesId ?? null, i.effectiveFrom, i.effectiveTo ?? null, i.reviewDueAt, hash, actor.id, i.idempotencyKey ?? null, now]);
      for (const p of params) await tx.query(`INSERT INTO "CountryPolicyParameter" ("versionId","key","kind","valueJson") VALUES ($1,$2,$3,$4::jsonb)`, [vid, p.key, reg.parameters[p.key]!.kind, p.value === null ? null : JSON.stringify(p.value)]);
      await appendAudit(tx, `SET:${setId}`, { subjectType: 'VERSION', subjectId: vid, event: 'CREATE_DRAFT', actorId: actor.id, actorRole: actor.role, reasonCode: 'CREATE_DRAFT', at: now, detail: { fp, versionNo: no } });
      return vid;
    });
    return this.view(id);
  }

  private checkValue(reg: Registry, key: string, value: unknown): void {
    const def = reg.parameters[key];
    if (!def) throw new CountryPolicyError('KEY_UNKNOWN', key);
    if (value !== null && value !== undefined && def.validate && !def.validate(value)) throw new CountryPolicyError('VALUE_INVALID', key);
  }

  /** Edit one value of a DRAFT. Only the author, only while DRAFT. A value entered here is never operational by itself. */
  async setValue(actor: PolicyActor, versionId: string, key: string, value: unknown | null): Promise<VersionView> {
    await this.db.transaction(async (tx) => {
      const l = await this.lockLoad(tx, versionId);
      await this.authorize(actor, 'policy.propose', this.ctxOf(l.set, versionId), 'AUTHOR');
      if (actor.id !== l.b.version.makerId) throw new CountryPolicyError('FORBIDDEN', 'only the author edits a draft');
      if (this.core.stateAt(l.b.events, this.at(l.b)) !== 'DRAFT') throw new CountryPolicyError('NOT_DRAFT', versionId);
      this.checkValue(l.reg, key, value);
      await tx.query(`UPDATE "CountryPolicyParameter" SET "valueJson" = $3::jsonb WHERE "versionId" = $1 AND "key" = $2`, [versionId, key, value === null || value === undefined ? null : JSON.stringify(value)]);
      const v = { ...l.b.version, params: l.b.version.params.map((p) => (p.key === key ? { key, value: value ?? null } : p)) };
      await tx.query(`UPDATE "CountryPolicyVersion" SET "contentHash" = $2 WHERE "id" = $1`, [versionId, this.core.contentHash(v)]);
      await appendAudit(tx, `SET:${l.set.setId}`, { subjectType: 'PARAMETER', subjectId: `${versionId}#${key}`, event: 'EDIT_DRAFT', actorId: actor.id, actorRole: actor.role, reasonCode: 'EDIT_DRAFT', at: this.nowIso(), detail: { key } });
    });
    return this.view(versionId);
  }

  async submit(actor: PolicyActor, versionId: string): Promise<VersionView> {
    await this.db.transaction(async (tx) => {
      const l = await this.lockLoad(tx, versionId);
      const stored = (await tx.query<{ contentHash: string }>(`SELECT "contentHash" FROM "CountryPolicyVersion" WHERE "id" = $1`, [versionId]))[0]!.contentHash;
      if (stored !== this.core.contentHash(l.b.version)) this.fail('CONTENT_HASH_MISMATCH');
      await this.run(tx, l, actor, 'SUBMIT', 'AUTHOR', 'policy.propose');
    });
    return this.view(versionId);
  }

  // ------------------------------------------------------------------------------------------------------------- validation (professional) and approval (governance)
  async recordValidation(actor: PolicyActor, versionId: string, i: RecordValidationInput): Promise<string> {
    return this.db.transaction(async (tx) => {
      const l = await this.lockLoad(tx, versionId);
      await this.authorize(actor, 'parameter.validate', this.ctxOf(l.set, versionId), 'RECORDER');
      if (actor.id === l.b.version.makerId) throw new CountryPolicyError('SAME_PERSON', 'the author cannot record a validation');
      const now = this.at(l.b);
      if (this.core.stateAt(l.b.events, now) !== 'PENDING_VALIDATION') throw new CountryPolicyError('GUARD_FAILED', 'validation is recorded while PENDING_VALIDATION', 'TRANSITION_NOT_ALLOWED');
      if (i.keys.length === 0) throw new CountryPolicyError('REFERENCE_INVALID', 'keys required');
      for (const k of i.keys) {
        const p = l.b.version.params.find((q) => q.key === k);
        if (!p) throw new CountryPolicyError('KEY_UNKNOWN', k);
        if (p.value === null) throw new CountryPolicyError('REFERENCE_INVALID', `${k} has no value to validate`);
        const need = this.core.REQUIRED_VALIDATOR[l.reg.parameters[k]!.kind];
        if (need === null) throw new CountryPolicyError('REFERENCE_INVALID', `${k} needs no professional validation`);
        if (need !== i.validatorKind) throw new CountryPolicyError('REFERENCE_INVALID', `${k} needs a ${need} validation`);
      }
      const refs = [i.validatorRef, ...i.documentRefs];
      if (i.documentRefs.length === 0 || !refs.every(isOpaqueRef)) throw new CountryPolicyError('REFERENCE_INVALID', 'opaque references only (no text, no names, no emails)');
      if (!this.allowTest && refs.some((r) => r.startsWith('TEST-ONLY'))) throw new CountryPolicyError('REFERENCE_INVALID', 'test evidence is not accepted');
      if (!isIso(i.validFrom) || (i.validUntil !== undefined && (!isIso(i.validUntil) || ms(i.validUntil) <= ms(i.validFrom)))) throw new CountryPolicyError('VALUE_INVALID', 'validity window');
      const id = randomUUID();
      await tx.query(
        `INSERT INTO "CountryPolicyValidation" ("id","versionId","keys","validatorKind","validatorRef","country","outcome","validFrom","validUntil","documentRefs","recordedBy","recordedAt") VALUES ($1,$2,$3::text[],$4,$5,$6,$7,$8::timestamptz,$9::timestamptz,$10::text[],$11,$12::timestamptz)`,
        [id, versionId, [...i.keys], i.validatorKind, i.validatorRef, l.set.country, i.outcome ?? 'VALIDATED', i.validFrom, i.validUntil ?? null, [...i.documentRefs], actor.id, now]);
      await appendAudit(tx, `SET:${l.set.setId}`, { subjectType: 'VALIDATION', subjectId: id, event: i.outcome === 'REJECTED' ? 'RECORD_REJECTED' : 'RECORD_VALIDATION', actorId: actor.id, actorRole: actor.role, reasonCode: 'VALIDATION', at: now, detail: { versionId, keys: [...i.keys], validatorKind: i.validatorKind } });
      return id;
    });
  }

  /** Revoke a validation record (the only mutation a record allows). Dependent parameters stop counting at once; history keeps the original. */
  async revokeValidation(actor: PolicyActor, recordId: string, reasonCode: string, reasonText?: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const r = (await tx.query<{ versionId: string }>(`SELECT "versionId" FROM "CountryPolicyValidation" WHERE "id" = $1`, [recordId]))[0];
      if (!r) throw new CountryPolicyError('NOT_FOUND', recordId);
      const l = await this.lockLoad(tx, r.versionId);
      await this.authorize(actor, 'parameter.validate', this.ctxOf(l.set, r.versionId), 'RECORDER');
      if (!reasonCode) throw new CountryPolicyError('GUARD_FAILED', 'reason required', 'REASON_REQUIRED');
      const now = this.at(l.b);
      const n = await tx.query<{ id: string }>(`UPDATE "CountryPolicyValidation" SET "revokedAt" = $2::timestamptz, "revokedBy" = $3, "revokedReason" = $4 WHERE "id" = $1 AND "revokedAt" IS NULL RETURNING "id"`, [recordId, now, actor.id, reasonCode]);
      if (n.length === 0) throw new CountryPolicyError('GUARD_FAILED', 'already revoked', 'ALREADY_REVOKED');
      await appendAudit(tx, `SET:${l.set.setId}`, { subjectType: 'VALIDATION', subjectId: recordId, event: 'REVOKE_VALIDATION', actorId: actor.id, actorRole: actor.role, reasonCode, ...(reasonText ? { reasonText } : {}), at: now, detail: { versionId: r.versionId } });
    });
  }

  async markValidated(actor: PolicyActor, versionId: string): Promise<VersionView> { await this.simple(versionId, actor, 'RECORD_VALIDATED', 'RECORDER', 'parameter.validate'); return this.view(versionId); }
  async returnToDraft(actor: PolicyActor, versionId: string, reasonCode: string): Promise<VersionView> {
    await this.db.transaction(async (tx) => { const l = await this.lockLoad(tx, versionId); const author = actor.id === l.b.version.makerId; await this.run(tx, l, actor, 'RETURN', author ? 'AUTHOR' : 'RECORDER', author ? 'policy.propose' : 'parameter.validate', { reasonCode }); });
    return this.view(versionId);
  }
  async approve(actor: PolicyActor, versionId: string, ticketNo: string): Promise<VersionView> {
    await this.db.transaction(async (tx) => {
      const l = await this.lockLoad(tx, versionId);
      const nb = await this.run(tx, l, actor, 'APPROVE', 'APPROVER', 'policy.approve', { ticketNo });
      await tx.query(`INSERT INTO "CountryPolicyApproval" ("id","versionId","approverId","mfaFresh","ticketNo","at") VALUES ($1,$2,$3,$4,$5,$6::timestamptz)`, [randomUUID(), versionId, actor.id, actor.mfaFresh === true, ticketNo, nb.events[nb.events.length - 1]!.at]);
    });
    return this.view(versionId);
  }
  /** Scheduling refuses a window that overlaps another operational or scheduled version of the set, unless it begins exactly where the other ends (or ends where it begins). */
  async schedule(actor: PolicyActor, versionId: string): Promise<VersionView> {
    await this.db.transaction(async (tx) => {
      const l = await this.lockLoad(tx, versionId);
      const v = l.b.version; const now = this.at(l.b); const end = (o: VersionBundle) => { const e = this.core.windowEnd(o); return e === undefined ? Number.POSITIVE_INFINITY : ms(e); };
      const clash = l.others.some((o) => ['ACTIVE', 'SCHEDULED', 'SUSPENDED'].includes(this.core.effectiveStateAt(l.reg, o, now)) && ms(o.version.effectiveFrom) < end(l.b) && ms(v.effectiveFrom) < end(o));
      if (clash) this.fail('VERSION_CONFLICT');
      await this.run(tx, l, actor, 'SCHEDULE', 'APPROVER', 'policy.schedule');
    });
    return this.view(versionId);
  }
  async withdraw(actor: PolicyActor, versionId: string, reasonCode: string): Promise<VersionView> { await this.simple(versionId, actor, 'WITHDRAW', 'APPROVER', 'policy.withdraw', { reasonCode }); return this.view(versionId); }
  async suspend(actor: PolicyActor, versionId: string, reasonCode: string, reasonText?: string): Promise<VersionView> {
    await this.simple(versionId, actor, 'SUSPEND', actor.kind === 'SYSTEM' ? 'SYSTEM' : 'SUSPENDER', actor.kind === 'SYSTEM' ? null : 'policy.suspend', { reasonCode, ...(reasonText ? { reasonText } : {}) }); return this.view(versionId);
  }
  /**
   * End the window of an ACTIVE or SUSPENDED version early (core event CLOSE_WINDOW, no state change). Version content is immutable, so the early end is an event in the append-only log.
   * One approver (human, `policy.close`) with a fresh step-up, a ticket and a reason; `closesAt` is not before now and strictly earlier than the current end. This is the first step of a
   * rollback or successor handover: close the old version at the successor's `effectiveFrom`, schedule the successor, activate it (the old one is then superseded).
   */
  async closeWindow(actor: PolicyActor, versionId: string, i: CloseWindowInput): Promise<VersionView> {
    if (!isIso(i?.closesAt)) throw new CountryPolicyError('VALUE_INVALID', 'closesAt must be ISO-8601 UTC');
    const closesAt = new Date(i.closesAt).toISOString(); // the hash-chained value is the millisecond form the database reads back
    await this.db.transaction(async (tx) => {
      const l = await this.lockLoad(tx, versionId);
      await this.run(tx, l, actor, 'CLOSE_WINDOW', 'APPROVER', 'policy.close', { closesAt, ticketNo: i.ticketNo, reasonCode: i.reasonCode, ...(i.reasonText ? { reasonText: i.reasonText } : {}), auditDetail: { closesAt, ticketNo: i.ticketNo } });
    });
    return this.view(versionId);
  }
  /** An approver activates a SCHEDULED version whose time has come (the clock does the same through `sweep`). */
  async activate(actor: PolicyActor, versionId: string): Promise<VersionView> {
    await this.db.transaction(async (tx) => { const l = await this.lockLoad(tx, versionId); await this.activateIn(tx, l, actor, 'APPROVER', 'policy.schedule'); });
    return this.view(versionId);
  }
  private async simple(versionId: string, actor: PolicyActor, event: EventName, role: Role, action: PolicyAction | null, x: Partial<TransitionRequest> & { reasonText?: string } = {}): Promise<void> {
    await this.db.transaction(async (tx) => { const l = await this.lockLoad(tx, versionId); await this.run(tx, l, actor, event, role, action, x); });
  }
  private async activateIn(tx: SqlTx, l: { set: PolicySet; b: VersionBundle; reg: Registry; others: VersionBundle[] }, actor: PolicyActor, role: Role, action: PolicyAction | null): Promise<VersionBundle> {
    const nb = await this.run(tx, l, actor, 'ACTIVATE', role, action);
    const prev = l.others.find((o) => this.core.windowEnd(o) === l.b.version.effectiveFrom);
    if (prev) {
      const st = this.core.stateAt(prev.events, nb.events[nb.events.length - 1]!.at);
      if (st === 'ACTIVE' || st === 'SUSPENDED') {
        const sys: PolicyActor = { id: 'system', kind: 'SYSTEM', role: 'system' };
        const r = this.core.transition(l.reg, prev, { event: 'SUPERSEDE', actorId: sys.id, role: 'SYSTEM', now: this.at(prev), successor: nb });
        if (r.ok) {
          await insertEvents(tx, prev.version.id, r.events);
          await appendAudit(tx, `SET:${l.set.setId}`, { subjectType: 'VERSION', subjectId: prev.version.id, event: 'SUPERSEDE', actorId: sys.id, actorRole: sys.role, reasonCode: 'SUPERSEDE', at: r.events[0]!.at, detail: { by: nb.version.id } });
        }
      }
    }
    return nb;
  }

  // ------------------------------------------------------------------------------------------------------------- two-person actions
  async requestResume(actor: PolicyActor, versionId: string, reasonCode: string, idempotencyKey?: string): Promise<string> {
    return this.requestAction(actor, 'RESUME_VERSION', versionId, { versionId, reasonCode, requesterMfa: actor.mfaFresh === true }, idempotencyKey, async (tx) => (await this.lockLoad(tx, versionId)).set);
  }
  async requestParameterResume(actor: PolicyActor, versionId: string, key: string, reasonCode: string, idempotencyKey?: string): Promise<string> {
    return this.requestAction(actor, 'RESUME_PARAMETER', `${versionId}#${key}`, { versionId, key, reasonCode, requesterMfa: actor.mfaFresh === true }, idempotencyKey, async (tx) => (await this.lockLoad(tx, versionId)).set);
  }
  async requestActivation(actor: PolicyActor, i: { domain: string; operation: string; country: string; legalEntityId?: string; productCode?: string; ticketNo: string }, idempotencyKey?: string): Promise<string> {
    const reg = this.reg(i.domain);
    if (!reg.operations[i.operation] || reg.operations[i.operation]!.class !== 'GATED') throw new CountryPolicyError('GUARD_FAILED', 'only GATED operations are activated', 'OPERATION_NOT_ACTIVATABLE');
    if (!reg.countries.includes(i.country)) throw new CountryPolicyError('COUNTRY_UNKNOWN', i.country);
    return this.requestAction(actor, 'ACTIVATE_OPERATION', `${i.domain}|${i.operation}|${i.country}|${i.legalEntityId ?? ''}|${i.productCode ?? ''}`, { ...i, requesterMfa: actor.mfaFresh === true }, idempotencyKey, async () => undefined, { domain: i.domain, country: i.country, legalEntityId: i.legalEntityId ?? null, productCode: i.productCode ?? null, operation: i.operation });
  }
  private async requestAction(actor: PolicyActor, kind: ActionKind, subjectKey: string, payload: Record<string, unknown>, idem: string | undefined, ctxOf: (tx: SqlTx) => Promise<PolicySet | undefined>, direct?: PolicyActionContext): Promise<string> {
    return this.db.transaction(async (tx) => {
      const set = await ctxOf(tx);
      await this.authorize(actor, ACTION_FOR[kind], direct ?? this.ctxOf(set!), 'APPROVER');
      if (idem) {
        const ex = (await tx.query<{ id: string; subjectKey: string }>(`SELECT "id","subjectKey" FROM "CountryPolicyAction" WHERE "idempotencyKey" = $1`, [idem]))[0];
        if (ex) { if (ex.subjectKey !== subjectKey) throw new CountryPolicyError('IDEMPOTENCY_CONFLICT', 'same key, different request'); return ex.id; }
      }
      const id = randomUUID();
      const now = this.nowIso();
      try {
        await tx.query(`INSERT INTO "CountryPolicyAction" ("id","kind","subjectKey","payload","requestedBy","requestedAt","idempotencyKey") VALUES ($1,$2,$3,$4::jsonb,$5,$6::timestamptz,$7)`, [id, kind, subjectKey, JSON.stringify(payload), actor.id, now, idem ?? null]);
      } catch (e) { if (/CountryPolicyAction_open_key/.test(String((e as Error).message))) throw new CountryPolicyError('GUARD_FAILED', 'a request for this subject is already pending', 'ACTION_ALREADY_PENDING'); throw e; }
      await appendAudit(tx, set ? `SET:${set.setId}` : `ACT:${String(payload.country)}`, { subjectType: 'ACTION', subjectId: id, event: `REQUEST_${kind}`, actorId: actor.id, actorRole: actor.role, reasonCode: String(payload.reasonCode ?? kind), at: now, detail: { subjectKey } });
      return id;
    });
  }
  /** The second person decides. The maker can never be the checker; the action executes in this transaction or not at all; a second decision on the same action is refused. */
  async decideAction(actor: PolicyActor, actionId: string, decision: 'APPROVE' | 'REJECT'): Promise<void> {
    await this.db.transaction(async (tx) => {
      const a = (await tx.query<{ id: string; kind: ActionKind; payload: Record<string, any>; requestedBy: string; status: string; subjectKey: string }>(`SELECT "id","kind","payload","requestedBy","status","subjectKey" FROM "CountryPolicyAction" WHERE "id" = $1 FOR UPDATE`, [actionId]))[0];
      if (!a) throw new CountryPolicyError('NOT_FOUND', actionId);
      if (a.status !== 'PENDING') throw new CountryPolicyError('ACTION_NOT_PENDING', actionId);
      if (a.requestedBy === actor.id) throw new CountryPolicyError('SAME_PERSON', 'the requester cannot decide');
      const now = this.nowIso();
      if (decision === 'REJECT') {
        await this.authorize(actor, ACTION_FOR[a.kind], { country: a.payload.country }, 'APPROVER');
        await tx.query(`UPDATE "CountryPolicyAction" SET "status"='REJECTED',"decidedBy"=$2,"decidedAt"=$3::timestamptz WHERE "id"=$1`, [actionId, actor.id, now]);
        return;
      }
      if (a.kind === 'RESUME_VERSION' || a.kind === 'RESUME_PARAMETER') {
        const l = await this.lockLoad(tx, a.payload.versionId);
        await this.authorize(actor, ACTION_FOR[a.kind], this.ctxOf(l.set, a.payload.versionId), 'APPROVER');
        const req: Partial<TransitionRequest> = { reasonCode: a.payload.reasonCode, secondApproverId: actor.id, secondMfaFresh: actor.mfaFresh === true, ...(a.kind === 'RESUME_PARAMETER' ? { parameterKey: a.payload.key } : {}) };
        // the requester is the actor of record; their step-up was captured at request time
        const r = this.core.transition(l.reg, l.b, { event: a.kind === 'RESUME_VERSION' ? 'RESUME' : 'RESUME_PARAMETER', actorId: a.requestedBy, role: 'APPROVER', now: this.at(l.b), mfaFresh: a.payload.requesterMfa === true, others: l.others, ...req } as TransitionRequest);
        if (!r.ok) this.fail(r.code);
        await insertEvents(tx, l.b.version.id, r.events);
        await appendAudit(tx, `SET:${l.set.setId}`, { subjectType: 'VERSION', subjectId: l.b.version.id, event: a.kind, actorId: actor.id, actorRole: actor.role, reasonCode: a.payload.reasonCode, at: r.events[0]!.at, detail: { requestedBy: a.requestedBy, actionId } });
      } else {
        const p = a.payload as { domain: string; operation: string; country: string; legalEntityId?: string; productCode?: string; ticketNo: string };
        await this.authorize(actor, 'operation.activate', { domain: p.domain, country: p.country, legalEntityId: p.legalEntityId ?? null, productCode: p.productCode ?? null, operation: p.operation }, 'APPROVER');
        if (actor.mfaFresh !== true || a.payload.requesterMfa !== true) throw new CountryPolicyError('GUARD_FAILED', 'fresh MFA required from both people', 'MFA_REQUIRED');
        await lockKey(tx, `ACT:${p.country}`);
        const reg = this.reg(p.domain);
        const ev = await this.evaluateIn(tx, p.domain, { ...reg, operations: { ...reg.operations, [p.operation]: { ...reg.operations[p.operation]!, requiresActivation: false } } }, { operation: p.operation, country: p.country, ...(p.legalEntityId ? { legalEntityId: p.legalEntityId } : {}), ...(p.productCode ? { productCode: p.productCode } : {}), asOf: now });
        if (ev.decision !== 'ALLOWED') throw new CountryPolicyError('ACTIVATION_PARAMETERS_INACTIVE', `${p.operation}: ${ev.missing.join(',') || ev.reasonCodes.join(',')}`, ev.reasonCodes[0]);
        try {
          await tx.query(`INSERT INTO "CountryPolicyActivation" ("id","domain","operation","country","legalEntityId","productCode","effectiveFrom","requestedBy","approvedBy","ticketNo","createdAt") VALUES ($1,$2,$3,$4,$5,$6,$7::timestamptz,$8,$9,$10,$7::timestamptz)`,
            [randomUUID(), p.domain, p.operation, p.country, p.legalEntityId ?? null, p.productCode ?? null, now, a.requestedBy, actor.id, p.ticketNo]);
        } catch (e) { if (/CountryPolicyActivation_open_key/.test(String((e as Error).message))) throw new CountryPolicyError('GUARD_FAILED', 'already activated', 'ALREADY_ACTIVE'); throw e; }
        await appendAudit(tx, `ACT:${p.country}`, { subjectType: 'OPERATION', subjectId: a.subjectKey, event: 'ACTIVATE', actorId: actor.id, actorRole: actor.role, reasonCode: 'ACTIVATE', at: now, detail: { requestedBy: a.requestedBy, ticketNo: p.ticketNo } });
      }
      await tx.query(`UPDATE "CountryPolicyAction" SET "status"='EXECUTED',"decidedBy"=$2,"decidedAt"=$3::timestamptz WHERE "id"=$1`, [actionId, actor.id, now]);
    });
  }

  async suspendParameter(actor: PolicyActor, versionId: string, key: string, reasonCode: string): Promise<void> {
    await this.simple(versionId, actor, 'SUSPEND_PARAMETER' as EventName, actor.kind === 'SYSTEM' ? 'SYSTEM' : 'SUSPENDER', actor.kind === 'SYSTEM' ? null : 'parameter.suspend', { reasonCode, parameterKey: key });
  }
  /** Close the activation window of an operation (one person). Re-activation needs two people again. */
  async suspendActivation(actor: PolicyActor, i: { domain: string; operation: string; country: string; legalEntityId?: string; productCode?: string }, reasonCode: string): Promise<void> {
    await this.authorize(actor, 'operation.suspend', { domain: i.domain, country: i.country, legalEntityId: i.legalEntityId ?? null, productCode: i.productCode ?? null, operation: i.operation }, actor.kind === 'SYSTEM' ? 'SYSTEM' : 'SUSPENDER');
    if (!reasonCode) throw new CountryPolicyError('GUARD_FAILED', 'reason required', 'REASON_REQUIRED');
    await this.db.transaction(async (tx) => { await lockKey(tx, `ACT:${i.country}`); await this.closeActivationWindow(tx, actor, i, reasonCode); });
  }
  private async closeActivationWindow(tx: SqlTx, actor: PolicyActor, i: { domain: string; operation: string; country: string; legalEntityId?: string; productCode?: string }, reasonCode: string): Promise<boolean> {
    const now = this.nowIso();
    const r = await tx.query<{ id: string }>(`UPDATE "CountryPolicyActivation" SET "effectiveTo" = GREATEST($6::timestamptz, "effectiveFrom"), "endedBy" = $7, "endedReason" = $8 WHERE "domain"=$1 AND "operation"=$2 AND "country"=$3 AND COALESCE("legalEntityId",'')=$4 AND COALESCE("productCode",'')=$5 AND "effectiveTo" IS NULL RETURNING "id"`,
      [i.domain, i.operation, i.country, i.legalEntityId ?? '', i.productCode ?? '', now, actor.id, reasonCode]);
    if (r.length === 0) return false;
    await appendAudit(tx, `ACT:${i.country}`, { subjectType: 'OPERATION', subjectId: `${i.domain}|${i.operation}|${i.country}|${i.legalEntityId ?? ''}|${i.productCode ?? ''}`, event: 'SUSPEND', actorId: actor.id, actorRole: actor.role, reasonCode, at: now, detail: {} });
    return true;
  }

  // ------------------------------------------------------------------------------------------------------------- the clock
  /** Materialise what time and validation lapses have already made true (lazily the core answers the same without it). Idempotent. SYSTEM actors only. */
  async sweep(actor: PolicyActor, opts: { domain?: string; country?: string } = {}): Promise<SweepResult> {
    await this.authorize(actor, 'policy.sweep', { country: opts.country }, 'SYSTEM');
    const out: SweepResult = { activated: [], superseded: [], expired: [], suspended: [], lapsed: [], reviewOverdue: [], activationsClosed: [] };
    const ids = await this.db.query<{ id: string }>(`SELECT DISTINCT s."id" FROM "CountryPolicySet" s JOIN "CountryPolicyVersion" v ON v."setId" = s."id" WHERE v."currentState" IN ('SCHEDULED','ACTIVE','SUSPENDED') AND ($1::text IS NULL OR s."domain" = $1) AND ($2::text IS NULL OR s."countryCode" = $2)`, [opts.domain ?? null, opts.country ?? null]);
    for (const { id: setId } of ids) {
      await this.db.transaction(async (tx) => {
        await lockKey(tx, `SET:${setId}`);
        let set = (await loadSets(tx, { setIds: [setId] }))[0]!; const reg = this.reg(set.domain); const now = this.nowIso();
        const by = (vid: string) => set.versions.find((v) => v.version.id === vid)!;
        const apply = async (b: VersionBundle, ev: EventName, extra: Partial<TransitionRequest> = {}): Promise<boolean> => {
          const r = this.core.transition(reg, b, { event: ev, actorId: actor.id, role: 'SYSTEM', now: ms(this.at(b)) >= ms(now) ? this.at(b) : now, others: set.versions.filter((o) => o.version.id !== b.version.id), reasonCode: ev, ...extra });
          if (!r.ok) return false;
          await insertEvents(tx, b.version.id, r.events);
          await appendAudit(tx, `SET:${setId}`, { subjectType: 'VERSION', subjectId: b.version.id, event: ev, actorId: actor.id, actorRole: actor.role, reasonCode: ev, at: r.events[0]!.at, detail: { sweep: true } });
          set = (await loadSets(tx, { setIds: [setId] }))[0]!;
          return true;
        };
        const ordered = (): VersionBundle[] => [...set.versions].sort((a, b) => a.version.versionNo - b.version.versionNo);
        // pass 1: activations first, so a successor that starts where its predecessor ends supersedes it (rather than the predecessor merely expiring)
        for (const v of ordered()) {
          const b = by(v.version.id); const logged = this.core.stateAt(b.events, now); const eff = this.core.effectiveStateAt(reg, b, now);
          if (logged === 'SCHEDULED' && ms(b.version.effectiveFrom) <= ms(now)) {
            if (eff === 'ACTIVE') { if (await apply(b, 'ACTIVATE')) { out.activated.push(b.version.id); await this.supersedePredecessor(tx, set, reg, by(b.version.id), actor, out); set = (await loadSets(tx, { setIds: [setId] }))[0]!; } }
            else if (eff === 'PENDING_VALIDATION' && (await apply(b, 'VALIDATION_LAPSED'))) out.lapsed.push(b.version.id);
          }
        }
        // pass 2: expiry, protective suspension, review alerts
        for (const v of ordered()) {
          const b = by(v.version.id); const logged = this.core.stateAt(b.events, now); const eff = this.core.effectiveStateAt(reg, b, now);
          if ((logged === 'ACTIVE' || logged === 'SUSPENDED') && eff === 'EXPIRED') { if (await apply(b, 'EXPIRE')) out.expired.push(b.version.id); }
          else if (logged === 'ACTIVE' && eff === 'SUSPENDED') { if (await apply(b, 'SUSPEND', { reasonCode: 'VALIDATION_LAPSED' })) out.suspended.push(b.version.id); }
          const cur = by(v.version.id);
          const st = this.core.stateAt(cur.events, now);
          if (['SCHEDULED', 'ACTIVE', 'SUSPENDED'].includes(st) && cur.version.reviewDueAt && ms(cur.version.reviewDueAt) <= ms(now)) {
            const seen = await tx.query(`SELECT 1 FROM "CountryPolicyAudit" WHERE "chainKey" = $1 AND "subjectType" = 'REVIEW' AND "subjectId" = $2`, [`SET:${setId}`, cur.version.id]);
            if (seen.length === 0) { await appendAudit(tx, `SET:${setId}`, { subjectType: 'REVIEW', subjectId: cur.version.id, event: 'REVIEW_OVERDUE', actorId: actor.id, actorRole: actor.role, reasonCode: 'REVIEW_OVERDUE', at: now, detail: {} }); out.reviewOverdue.push(cur.version.id); }
          }
        }
      });
    }
    // activation windows whose parameters are no longer operational are closed (re-activation needs two people)
    const wins = await this.db.query<{ domain: string; operation: string; country: string; legalEntityId: string | null; productCode: string | null }>(`SELECT "domain","operation","country","legalEntityId","productCode" FROM "CountryPolicyActivation" WHERE "effectiveTo" IS NULL AND ($1::text IS NULL OR "domain" = $1) AND ($2::text IS NULL OR "country" = $2)`, [opts.domain ?? null, opts.country ?? null]);
    for (const w of wins) {
      await this.db.transaction(async (tx) => {
        await lockKey(tx, `ACT:${w.country}`);
        const reg = this.reg(w.domain);
        const ev = await this.evaluateIn(tx, w.domain, { ...reg, operations: { ...reg.operations, [w.operation]: { ...reg.operations[w.operation]!, requiresActivation: false } } }, { operation: w.operation, country: w.country, ...(w.legalEntityId ? { legalEntityId: w.legalEntityId } : {}), ...(w.productCode ? { productCode: w.productCode } : {}), asOf: this.nowIso() });
        if (ev.decision !== 'ALLOWED' && (await this.closeActivationWindow(tx, actor, { domain: w.domain, operation: w.operation, country: w.country, ...(w.legalEntityId ? { legalEntityId: w.legalEntityId } : {}), ...(w.productCode ? { productCode: w.productCode } : {}) }, 'PARAMETERS_INACTIVE'))) out.activationsClosed.push(`${w.operation}|${w.country}`);
      });
    }
    return out;
  }
  private async supersedePredecessor(tx: SqlTx, set: PolicySet, reg: Registry, succ: VersionBundle, actor: PolicyActor, out: SweepResult): Promise<void> {
    const prev = set.versions.find((o) => o.version.id !== succ.version.id && this.core.windowEnd(o) === succ.version.effectiveFrom);
    if (!prev) return;
    const r = this.core.transition(reg, prev, { event: 'SUPERSEDE', actorId: actor.id, role: 'SYSTEM', now: this.at(prev), successor: succ });
    if (!r.ok) return;
    await insertEvents(tx, prev.version.id, r.events);
    await appendAudit(tx, `SET:${set.setId}`, { subjectType: 'VERSION', subjectId: prev.version.id, event: 'SUPERSEDE', actorId: actor.id, actorRole: actor.role, reasonCode: 'SUPERSEDE', at: r.events[0]!.at, detail: { by: succ.version.id, sweep: true } });
    out.superseded.push(prev.version.id);
  }

  // ------------------------------------------------------------------------------------------------------------- reads, evaluation, integrity
  /** Evaluate one operation as of an instant (default now). GATED operations fail closed when the store cannot answer; ALWAYS_AVAILABLE operations never read the store. */
  async evaluate(domain: string, ctx: { operation: string; country: string; legalEntityId?: string; productCode?: string; providerClass?: string; asOf?: string; deployed?: 'YES' | 'NO' | 'UNKNOWN' }): Promise<PolicyEvaluation> {
    const reg = this.reg(domain); const asOf = ctx.asOf ?? this.nowIso();
    const full = { ...ctx, asOf };
    const op = reg.operations[ctx.operation];
    if (!op || op.class !== 'GATED') return this.core.evaluate(reg, [], [], full);
    try { return await this.db.transaction((tx) => this.evaluateIn(tx, domain, reg, full)); }
    catch { return { ...this.core.evaluate(reg, [], [], { ...full, snapshot: 'COLD' }), reasonCodes: ['STORE_UNAVAILABLE'], failClosedReason: 'STORE_UNAVAILABLE' }; }
  }
  private async evaluateIn(tx: SqlTx, domain: string, reg: Registry, c: Parameters<PolicyCore['evaluate']>[3]): Promise<PolicyEvaluation> {
    const sets = await loadSets(tx, { domain, country: c.country });
    const acts: ActivationWindow[] = await loadActivations(tx, { domain, country: c.country });
    return this.core.evaluate(reg, sets, acts, c);
  }

  async view(versionId: string, asOf?: string): Promise<VersionView> {
    return this.db.transaction(async (tx) => {
      const { setId } = await this.versionSet(tx, versionId);
      const set = (await loadSets(tx, { setIds: [setId] }))[0]!; const b = set.versions.find((v) => v.version.id === versionId)!; const reg = this.reg(set.domain); const t = asOf ?? this.nowIso();
      const susp = new Set<string>(); for (const e of b.events) if (ms(e.at) <= ms(t) && e.parameterKey) { if (e.event === 'SUSPEND_PARAMETER') susp.add(e.parameterKey); else if (e.event === 'RESUME_PARAMETER') susp.delete(e.parameterKey); }
      const kinds = Object.fromEntries(Object.entries(reg.parameters).map(([k, d]) => [k, d.kind]));
      return {
        id: versionId, setId, domain: set.domain, country: set.country, ...(set.legalEntityId ? { legalEntityId: set.legalEntityId } : {}), ...(set.productCode ? { productCode: set.productCode } : {}), ...(set.providerClass ? { providerClass: set.providerClass } : {}),
        versionNo: b.version.versionNo, state: this.core.effectiveStateAt(reg, b, t), loggedState: this.core.stateAt(b.events, t), effectiveFrom: b.version.effectiveFrom, ...(b.version.effectiveTo ? { effectiveTo: b.version.effectiveTo } : {}),
        ...(this.core.windowEnd(b) ? { windowEnd: this.core.windowEnd(b)! } : {}),
        reviewDueAt: b.version.reviewDueAt ?? '', makerId: b.version.makerId, asOf: t,
        parameters: b.version.params.map((p) => ({ key: p.key, kind: kinds[p.key] ?? 'UNKNOWN', value: p.value, suspended: susp.has(p.key), validated: p.value !== null && this.isBacked(reg, b, p.key, t) })),
        records: b.records.map((r) => ({ id: r.id, keys: r.keys, validatorKind: r.validatorKind, outcome: r.outcome, valid: this.core.recordValidAt(r, t), revoked: r.revokedAt !== undefined && ms(r.revokedAt) <= ms(t) })),
      };
    });
  }
  private isBacked(reg: Registry, b: VersionBundle, key: string, t: string): boolean {
    const need = this.core.REQUIRED_VALIDATOR[reg.parameters[key]?.kind ?? 'LEGAL'];
    return need === null || b.records.some((r) => r.validatorKind === need && r.country === b.version.country && r.keys.includes(key) && this.core.recordValidAt(r, t));
  }
  async list(actor: PolicyActor, f: { domain?: string; country?: string }): Promise<VersionView[]> {
    await this.authorize(actor, 'policy.read', { ...(f.domain ? { domain: f.domain } : {}), ...(f.country ? { country: f.country } : {}) });
    const ids = await this.db.query<{ id: string }>(`SELECT v."id" FROM "CountryPolicyVersion" v JOIN "CountryPolicySet" s ON s."id" = v."setId" WHERE ($1::text IS NULL OR s."domain" = $1) AND ($2::text IS NULL OR s."countryCode" = $2) ORDER BY s."countryCode", v."createdAt", v."versionNo"`, [f.domain ?? null, f.country ?? null]);
    const out: VersionView[] = []; for (const { id } of ids) out.push(await this.view(id)); return out;
  }
  async history(actor: PolicyActor, versionId: string): Promise<{ events: readonly import('./country-policy-core.port').PolicyEvent[]; audit: Awaited<ReturnType<typeof readAudit>> }> {
    return this.db.transaction(async (tx) => {
      const { setId } = await this.versionSet(tx, versionId); const set = (await loadSets(tx, { setIds: [setId] }))[0]!;
      await this.authorize(actor, 'policy.read', this.ctxOf(set, versionId));
      return { events: set.versions.find((v) => v.version.id === versionId)!.events, audit: (await readAudit(tx, `SET:${setId}`)).filter((a) => a.subjectId === versionId || a.subjectId.startsWith(`${versionId}#`) || (a.detail as { versionId?: string })?.versionId === versionId) };
    });
  }
  /** Tamper check: every version's event chain, the set's audit chain, and each version's content hash. */
  async verifyIntegrity(setId: string): Promise<{ ok: boolean; problems: string[] }> {
    return this.db.transaction(async (tx) => {
      const problems: string[] = []; const set = (await loadSets(tx, { setIds: [setId] }))[0];
      if (!set) return { ok: false, problems: ['SET_NOT_FOUND'] };
      for (const b of set.versions) {
        const bad = this.core.verifyEventChain(b.events); if (bad !== null) problems.push(`EVENT_CHAIN:${b.version.id}:${bad}`);
        const stored = (await tx.query<{ contentHash: string; currentState: string; closesAt: string | null }>(`SELECT "contentHash","currentState",${TS('"closesAt"')} AS "closesAt" FROM "CountryPolicyVersion" WHERE "id" = $1`, [b.version.id]))[0]!;
        if (stored.contentHash !== this.core.contentHash(b.version)) problems.push(`CONTENT_HASH:${b.version.id}`);
        const logged = b.events.length ? b.events[b.events.length - 1]!.to : 'DRAFT';
        if (stored.currentState !== logged) problems.push(`STATE_CACHE:${b.version.id}`);
        const closes = b.events.filter((e) => e.event === 'CLOSE_WINDOW' && e.closesAt !== undefined).map((e) => ms(e.closesAt!)); const wantClose = closes.length ? new Date(Math.min(...closes)).toISOString() : null;
        if ((stored.closesAt ?? null) !== wantClose) problems.push(`WINDOW_END_CACHE:${b.version.id}`);
      }
      const a = verifyAuditChain(await readAudit(tx, `SET:${setId}`)); if (a) problems.push(`AUDIT_CHAIN:${a.seq}:${a.reason}`);
      return { ok: problems.length === 0, problems };
    });
  }
  async verifyActivationChain(country: string): Promise<{ ok: boolean; problems: string[] }> {
    const a = verifyAuditChain(await this.db.transaction((tx) => readAudit(tx, `ACT:${country}`)));
    return { ok: a === null, problems: a ? [`AUDIT_CHAIN:${a.seq}:${a.reason}`] : [] };
  }
  async lastActivity(chainKey: string): Promise<string | undefined> { return this.db.transaction((tx) => lastAuditAt(tx, chainKey)); }
}
export { TS };
