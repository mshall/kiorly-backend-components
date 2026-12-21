/**
 * Control Center Executive Action Center, slice M-2 (management by exception). Pure module: no I/O, no storage, no network, no automatic action.
 *
 * It maps the nine existing Operations Center queues (ops-queue-board.ts) onto the vendored engine's exception taxonomy (`exceptionCenter`, @kiorly/engines 0.26.0),
 * evaluates configurable deterministic rules over the board's own server-computed counts, and wraps the engine's record store with the lifecycle this programme needs
 * (REOPENED, SUPPRESSED_WITH_JUSTIFICATION, critical items that cannot be resolved without verification).
 *
 * Rules that hold everywhere below:
 *  - Facts come from the server-side board (`factsFromBoard`). A client-supplied fact set is SIMULATION only: it is evaluated for preview, never stored, never ranked in a feed.
 *  - Visibility follows the same gate as the underlying queue (`canSeeQueue`) and the same market scope as the resource scope helpers. A feed is built only from
 *    facts of queues the viewer may open, so counts, ranking and chart labels cannot reveal a queue, market or record the viewer could not open.
 *  - A missing, unavailable or disabled source is a degraded state (UNAVAILABLE / ACTIVITY_UNKNOWN), never a zero and never "inactive".
 *  - No existing case system is duplicated: `caseRef` points at an existing resolution case, support ticket or CS task. Nothing here changes prices, charges, suspends,
 *    grants privileges or activates anything; every feed item reports `automaticAction: false`.
 *
 * Wired by M-9: control-center-exception-feed.controller.ts / .service.ts (read-only feed route), catalogue flag, route inventory, ops queues page, locales, docs.
 */
import { exceptionCenter } from '@kiorly/engines';
import { badRequest, conflict, forbidden } from '../common/errors';
import type { RoleAssignment } from '../auth/assignments-public';
import { isPlatformOwner } from '../auth/auth-public';
import { QUEUE_DEFS, canSeeQueue, type QueueDef, type QueueId, type SlaState } from './ops-queue-board';
import { resolveResourceMarkets } from './control-center-resource-scope';

export type ExceptionKind = exceptionCenter.ExceptionKind;
export type Severity = exceptionCenter.Severity;
export const SEVERITIES: readonly Severity[] = ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'];
const SEV_RANK: Record<Severity, number> = { CRITICAL: 0, HIGH: 1, MEDIUM: 2, LOW: 3 };

/** Flag that gates the whole surface. Default OFF: launch-locked in the flag catalogue (control-plane/flag-catalogue.ts). */
export const EXCEPTION_FEED_FLAG = 'control_center.exception_feed_v1';

const TENANT = 'control-center';
const PRODUCT = 'control-center';

/** Queue to engine kind. One taxonomy, no new kinds. SECURITY has no queue today; the security feed shows IDENTITY and INTEGRATION work. */
export const QUEUE_KIND: Readonly<Record<QueueId, ExceptionKind>> = {
  partners: 'REGISTRATION',
  leads: 'REGISTRATION',
  flags: 'INTEGRATION',
  outbox: 'INTEGRATION',
  safety: 'CLINICAL_WORKFLOW',
  labHolds: 'LAB_SAMPLE',
  support: 'COMMUNICATION',
  resolution: 'FINANCIAL',
  identity: 'IDENTITY',
};

/** Queues whose items always keep full visibility to the lifecycle (never cooled down or suppressed): engine rule "a metric must never hide a safety signal". */
export const isCriticalClass = (kind: ExceptionKind, severity: Severity): boolean =>
  severity === 'CRITICAL' || kind === 'SECURITY' || exceptionCenter.ROUTING[kind].clinicalSensitive;

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Facts
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

/** One queue as measured by the board for the calling principal. Shape-compatible with the board service's `BoardItem`. */
export interface QueueFact {
  id: QueueId;
  state: 'ok' | 'unavailable' | 'disabled';
  count: number | null;
  oldestAt: string | null;
  owner: { mine: number; unassigned: number } | null;
  sla: { state: SlaState; breached: number; atRisk: number; nextDueAt: string | null };
  highPriority?: number;
  marketFilter?: 'applied' | 'not_supported' | null;
  /** Reference to an EXISTING case, ticket or task that already tracks this work. Never created here. */
  caseRef?: string | null;
}

export interface FactBatch {
  readonly provenance: 'AUTHORITATIVE' | 'SIMULATION';
  readonly generatedAt: string;
  readonly facts: readonly QueueFact[];
  /** Market the board was filtered to (regional feed only). */
  readonly market?: string;
}

const AUTHORITATIVE = new WeakSet<object>();

/** Only server code holding a board result can mint an authoritative batch. A client body, even one claiming provenance, is never in this registry. */
export function factsFromBoard(board: { generatedAt: string; filters?: { market?: string }; items: readonly QueueFact[] }): FactBatch {
  const b: FactBatch = Object.freeze({ provenance: 'AUTHORITATIVE', generatedAt: board.generatedAt, facts: board.items.map((i) => ({ ...i })), market: board.filters?.market });
  AUTHORITATIVE.add(b);
  return b;
}

/** Client-supplied facts: simulation only. */
export function simulationBatch(generatedAt: string, facts: readonly QueueFact[], market?: string): FactBatch {
  return Object.freeze({ provenance: 'SIMULATION', generatedAt, facts: facts.map((f) => ({ ...f })), market });
}

const isAuthoritative = (b: FactBatch): boolean => AUTHORITATIVE.has(b) && b.provenance === 'AUTHORITATIVE';

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Rules (deterministic, configurable)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export type RuleId = 'SLA_BREACHED' | 'SLA_AT_RISK' | 'UNASSIGNED_AGED' | 'BACKLOG' | 'AGED' | 'ANY_OPEN';

export interface QueueRule {
  slaBreached: Severity | null;
  slaAtRisk: Severity | null;
  /** Owner-bearing queues only: unassigned items while the oldest open item is older than `afterMs`. */
  unassignedAged: { afterMs: number; severity: Severity } | null;
  backlog: { count: number; severity: Severity } | null;
  aged: { afterMs: number; severity: Severity } | null;
  anyOpen: Severity | null;
}

export interface RuleConfig {
  /** A fact batch older than this is treated as unknown, not as current. */
  staleAfterMs: number;
  /** After VERIFIED or CLOSED, a re-detection inside this window is counted, not re-raised. Never applies to critical-class items. */
  cooldownMs: Record<Severity, number>;
  /** Exception-handling SLA from detection (response target), by severity. Escalates one level each time it elapses. */
  slaHours: Record<Severity, number>;
  maxSuppressionMs: number;
  minJustificationChars: number;
  maxEscalationLevel: number;
  queues: Record<QueueId, QueueRule>;
}

const HOUR = 3_600_000;
const none: QueueRule = { slaBreached: 'HIGH', slaAtRisk: 'MEDIUM', unassignedAged: { afterMs: 4 * HOUR, severity: 'MEDIUM' }, backlog: { count: 50, severity: 'MEDIUM' }, aged: { afterMs: 72 * HOUR, severity: 'LOW' }, anyOpen: null };

export const DEFAULT_RULES: RuleConfig = {
  staleAfterMs: 15 * 60_000,
  cooldownMs: { CRITICAL: 0, HIGH: HOUR, MEDIUM: 6 * HOUR, LOW: 24 * HOUR },
  slaHours: { CRITICAL: 1, HIGH: 4, MEDIUM: 24, LOW: 72 },
  maxSuppressionMs: 30 * 24 * HOUR,
  minJustificationChars: 20,
  maxEscalationLevel: 3,
  queues: {
    partners: { ...none },
    leads: { ...none },
    flags: { ...none },
    outbox: { ...none, anyOpen: 'HIGH' },
    safety: { ...none, slaBreached: 'CRITICAL', slaAtRisk: 'HIGH', anyOpen: 'MEDIUM' },
    labHolds: { ...none, aged: { afterMs: 24 * HOUR, severity: 'HIGH' }, anyOpen: 'LOW' },
    support: { ...none },
    resolution: { ...none },
    identity: { ...none, aged: { afterMs: 72 * HOUR, severity: 'MEDIUM' } },
  },
};

/** Merge overrides over the defaults. Unknown queues or severities are refused, never ignored. */
export function resolveRules(over: { staleAfterMs?: number; cooldownMs?: Partial<Record<Severity, number>>; slaHours?: Partial<Record<Severity, number>>; queues?: Partial<Record<QueueId, Partial<QueueRule>>> } = {}): RuleConfig {
  const known = new Set<string>(QUEUE_DEFS.map((q) => q.id));
  const sevOk = (s: unknown) => s === null || (typeof s === 'string' && (SEVERITIES as readonly string[]).includes(s));
  const cfg: RuleConfig = JSON.parse(JSON.stringify(DEFAULT_RULES));
  if (over.staleAfterMs !== undefined) {
    if (!(over.staleAfterMs > 0)) throw badRequest('RULE_INVALID', 'staleAfterMs must be positive', { field: 'staleAfterMs' });
    cfg.staleAfterMs = over.staleAfterMs;
  }
  for (const [k, v] of Object.entries(over.cooldownMs ?? {})) { if (!sevOk(k) || !(Number(v) >= 0)) throw badRequest('RULE_INVALID', 'cooldownMs', { field: k }); cfg.cooldownMs[k as Severity] = Number(v); }
  for (const [k, v] of Object.entries(over.slaHours ?? {})) { if (!sevOk(k) || !(Number(v) > 0)) throw badRequest('RULE_INVALID', 'slaHours', { field: k }); cfg.slaHours[k as Severity] = Number(v); }
  for (const [q, r] of Object.entries(over.queues ?? {})) {
    if (!known.has(q)) throw badRequest('RULE_INVALID', 'unknown queue', { field: q });
    const next = { ...cfg.queues[q as QueueId], ...r } as QueueRule;
    const sevs = [next.slaBreached, next.slaAtRisk, next.anyOpen, next.unassignedAged?.severity ?? null, next.backlog?.severity ?? null, next.aged?.severity ?? null];
    if (!sevs.every(sevOk)) throw badRequest('RULE_INVALID', 'severity', { field: q });
    cfg.queues[q as QueueId] = next;
  }
  return cfg;
}

export type DataState = 'OK' | 'ACTIVITY_UNKNOWN' | 'UNAVAILABLE';
export interface Degraded { queueId: QueueId; dataState: Exclude<DataState, 'OK'>; reason: 'SOURCE_UNAVAILABLE' | 'FEATURE_DISABLED' | 'NO_COUNT' | 'MISSING_FACT' | 'STALE_FACTS' | 'MARKET_NOT_ATTRIBUTABLE' }

export interface Candidate {
  queueId: QueueId;
  kind: ExceptionKind;
  severity: Severity;
  dedupeKey: string;
  reasons: RuleId[];
  /** Viewer-scoped. Lives on the candidate and the feed item only, never in the stored record. */
  count: number;
  oldestAt: string | null;
  unassigned: number | null;
  /** Deadline recorded by the domain itself; null when the domain records none (no invented SLA). */
  domainDueAt: string | null;
  caseRef: string | null;
}

export const dedupeKeyFor = (q: QueueId): string => `cc:queue:${q}`;
const queueOfKey = (k: string): QueueId | null => (k.startsWith('cc:queue:') ? (k.slice(9) as QueueId) : null);
const maxSev = (a: Severity, b: Severity): Severity => (SEV_RANK[a] <= SEV_RANK[b] ? a : b);

/**
 * Evaluate the rules for the queues the caller may open. Facts of any other queue are ignored (never counted, never reported as degraded: the caller
 * must not learn the queue exists). A queue without a usable fact is degraded.
 */
export function evaluate(batch: FactBatch, visible: readonly QueueDef[], cfg: RuleConfig, now: Date, opts: { requireMarket?: boolean } = {}): { candidates: Candidate[]; degraded: Degraded[] } {
  const candidates: Candidate[] = []; const degraded: Degraded[] = [];
  const stale = now.getTime() - Date.parse(batch.generatedAt) > cfg.staleAfterMs || !Number.isFinite(Date.parse(batch.generatedAt));
  const byId = new Map(batch.facts.map((f) => [f.id, f] as const));
  for (const def of visible) {
    const f = byId.get(def.id);
    if (stale) { degraded.push({ queueId: def.id, dataState: 'ACTIVITY_UNKNOWN', reason: 'STALE_FACTS' }); continue; }
    if (!f) { degraded.push({ queueId: def.id, dataState: 'ACTIVITY_UNKNOWN', reason: 'MISSING_FACT' }); continue; }
    if (f.state === 'unavailable') { degraded.push({ queueId: def.id, dataState: 'UNAVAILABLE', reason: 'SOURCE_UNAVAILABLE' }); continue; }
    if (f.state === 'disabled') { degraded.push({ queueId: def.id, dataState: 'ACTIVITY_UNKNOWN', reason: 'FEATURE_DISABLED' }); continue; }
    if (typeof f.count !== 'number' || !Number.isFinite(f.count) || f.count < 0) { degraded.push({ queueId: def.id, dataState: 'ACTIVITY_UNKNOWN', reason: 'NO_COUNT' }); continue; }
    if (opts.requireMarket && f.marketFilter !== 'applied') { degraded.push({ queueId: def.id, dataState: 'ACTIVITY_UNKNOWN', reason: 'MARKET_NOT_ATTRIBUTABLE' }); continue; }
    if (f.count === 0) continue; // measured and empty: a real zero
    const r = cfg.queues[def.id]; const reasons: RuleId[] = []; let sev: Severity | null = null;
    const hit = (id: RuleId, s: Severity | null) => { if (!s) return; reasons.push(id); sev = sev ? maxSev(sev, s) : s; };
    if (f.sla.breached > 0) hit('SLA_BREACHED', r.slaBreached);
    if (f.sla.atRisk > 0) hit('SLA_AT_RISK', r.slaAtRisk);
    const age = f.oldestAt ? now.getTime() - Date.parse(f.oldestAt) : null;
    if (r.unassignedAged && def.owner && f.owner && f.owner.unassigned > 0 && age !== null && age >= r.unassignedAged.afterMs) hit('UNASSIGNED_AGED', r.unassignedAged.severity);
    if (r.backlog && f.count >= r.backlog.count) hit('BACKLOG', r.backlog.severity);
    if (r.aged && age !== null && age >= r.aged.afterMs) hit('AGED', r.aged.severity);
    if (r.anyOpen) hit('ANY_OPEN', r.anyOpen);
    if (!sev) continue;
    candidates.push({
      queueId: def.id, kind: QUEUE_KIND[def.id], severity: sev, dedupeKey: dedupeKeyFor(def.id), reasons, count: f.count, oldestAt: f.oldestAt,
      unassigned: def.owner && f.owner ? f.owner.unassigned : null, domainDueAt: f.sla.nextDueAt, caseRef: f.caseRef ?? null,
    });
  }
  return { candidates, degraded };
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Lifecycle (engine records + overlay)
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export type DisplayState = exceptionCenter.ExState | 'REOPENED' | 'SUPPRESSED_WITH_JUSTIFICATION';
export interface Actor { sub: string; roles: readonly string[] }

interface Overlay {
  queueId: QueueId;
  reopened: boolean;
  reopenCount: number;
  cooldownRepeats: number;
  suppressed: { until: string; justification: string; by: string; at: string } | null;
  suppressedHits: number;
  verification: { method: string; evidenceRef: string; by: string; at: string } | null;
  lastObservedAt: string;
  audit: Array<{ at: string; actor: string; action: string; note?: string }>;
}

export type ObserveStatus = 'RAISED' | 'DEDUPED' | 'REOPENED' | 'COOLDOWN' | 'SUPPRESSED' | 'IGNORED_LATE' | 'IGNORED_DUPLICATE' | 'IGNORED_SIMULATION';

const FINAL: ReadonlySet<string> = new Set(['CLOSED', 'CANCELLED']);
const defOf = (q: QueueId): QueueDef => QUEUE_DEFS.find((d) => d.id === q) as QueueDef;

export class ExceptionLifecycle {
  private readonly engine: exceptionCenter.ExceptionCenter;
  private readonly over = new Map<string, Overlay>();
  private readonly seen = new Set<string>();
  private clockAt = '';

  constructor(private readonly now: () => string, private readonly cfg: RuleConfig = DEFAULT_RULES) {
    this.engine = new exceptionCenter.ExceptionCenter(() => this.clockAt, { lowRiskSuppressionMs: 15 * 60_000 });
  }

  private at<T>(iso: string, fn: () => T): T { this.clockAt = iso; return fn(); }
  private ov(id: string): Overlay { const o = this.over.get(id); if (!o) throw conflict('EXCEPTION_UNKNOWN', 'Unknown exception'); return o; }
  private rec(id: string): exceptionCenter.ExceptionRecord { const r = this.engine.get(id, TENANT); if (!r) throw conflict('EXCEPTION_UNKNOWN', 'Unknown exception'); return r; }
  private log(o: Overlay, actor: string, action: string, at: string, note?: string) { o.audit.push({ at, actor, action, ...(note ? { note } : {}) }); }

  /** The latest record for a dedupe key, final or not. */
  find(dedupeKey: string): exceptionCenter.ExceptionRecord | undefined {
    const all = this.engine.list(TENANT).filter((r) => r.dedupeKey === dedupeKey);
    return all.find((r) => !FINAL.has(r.state)) ?? all[all.length - 1];
  }

  /**
   * Feed a detection in. Idempotent per (key, observedAt); an observation older than the last one for the key is late and changes nothing; repeats of a
   * verified/closed item inside the cooldown are counted, except critical-class items, which always reopen.
   */
  observe(c: Candidate, observedAt: string, provenance: 'AUTHORITATIVE' | 'SIMULATION' = 'AUTHORITATIVE'): { status: ObserveStatus; id?: string } {
    if (provenance !== 'AUTHORITATIVE') return { status: 'IGNORED_SIMULATION' };
    const dupKey = `${c.dedupeKey}@${observedAt}`;
    if (this.seen.has(dupKey)) return { status: 'IGNORED_DUPLICATE' };
    const prev = this.find(c.dedupeKey);
    const po = prev ? this.over.get(prev.id) : undefined;
    if (po && Date.parse(observedAt) < Date.parse(po.lastObservedAt)) return { status: 'IGNORED_LATE', id: prev!.id };
    this.seen.add(dupKey);
    const critical = isCriticalClass(c.kind, c.severity);

    if (prev && po && (prev.state === 'VERIFIED' || prev.state === 'CLOSED' || prev.state === 'RESOLVED')) {
      const lastMove = Date.parse(prev.history[prev.history.length - 1].at);
      const coolingDown = prev.state !== 'RESOLVED' && !critical && Date.parse(observedAt) - lastMove < this.cfg.cooldownMs[c.severity];
      po.lastObservedAt = observedAt;
      if (coolingDown) { po.cooldownRepeats++; prev.lastSeen = observedAt; return { status: 'COOLDOWN', id: prev.id }; }
      this.at(observedAt, () => this.engine.step(prev.id, TENANT, 'INVESTIGATING', 'system', 'condition recurred'));
      po.reopened = true; po.reopenCount++; po.verification = null; prev.occurrences++; prev.lastSeen = observedAt;
      if (SEV_RANK[c.severity] < SEV_RANK[prev.severity]) { prev.severity = c.severity; prev.slaDueAt = this.slaAt(c.severity, observedAt); }
      this.log(po, 'system', 'REOPENED', observedAt);
      return { status: 'REOPENED', id: prev.id };
    }
    if (prev && po && po.suppressed && Date.parse(po.suppressed.until) > Date.parse(observedAt)) {
      po.suppressedHits++; po.lastObservedAt = observedAt; prev.lastSeen = observedAt;
      return { status: 'SUPPRESSED', id: prev.id };
    }
    const sevBefore = prev && !FINAL.has(prev.state) ? prev.severity : null;
    const out = this.at(observedAt, () => this.engine.raise({
      tenant: TENANT, product: PRODUCT, kind: c.kind, severity: c.severity, dedupeKey: c.dedupeKey,
      summary: `queue:${c.queueId}`, evidenceRefs: c.caseRef ? [c.caseRef] : [], actionRef: c.caseRef,
    }));
    // The engine's own table is 1/4/24/72h; the configured table is authoritative so that the SLA is one number in one place.
    if (!out.deduped || out.record.severity !== sevBefore) out.record.slaDueAt = this.slaAt(out.record.severity, observedAt);
    let o = this.over.get(out.record.id);
    if (!o) { o = { queueId: c.queueId, reopened: false, reopenCount: 0, cooldownRepeats: 0, suppressed: null, suppressedHits: 0, verification: null, lastObservedAt: observedAt, audit: [] }; this.over.set(out.record.id, o); }
    o.lastObservedAt = observedAt;
    return { status: out.deduped ? 'DEDUPED' : 'RAISED', id: out.record.id };
  }

  private slaAt(s: Severity, at: string): string { return new Date(Date.parse(at) + this.cfg.slaHours[s] * HOUR).toISOString(); }

  private authorise(actor: Actor, id: string): { r: exceptionCenter.ExceptionRecord; o: Overlay } {
    const r = this.rec(id); const o = this.ov(id);
    if (!canSeeQueue(actor.roles, defOf(o.queueId))) throw forbidden('EXCEPTION_FORBIDDEN', 'Not allowed for this exception');
    return { r, o };
  }

  /** Ownership. The assignee must themselves be able to open the underlying queue; one owner at a time, reassignment is audited. */
  assign(id: string, actor: Actor, assignee: Actor): exceptionCenter.ExceptionRecord {
    const { r, o } = this.authorise(actor, id);
    if (!canSeeQueue(assignee.roles, defOf(o.queueId))) throw forbidden('ASSIGNEE_NOT_QUALIFIED', 'Assignee cannot open this queue');
    const at = this.now();
    this.at(at, () => this.engine.assign(id, TENANT, assignee.sub, actor.sub, [r.responsibleRole]));
    this.log(o, actor.sub, 'ASSIGNED', at, assignee.sub);
    return r;
  }

  advance(id: string, actor: Actor, to: 'INVESTIGATING' | 'ACTION_REQUIRED', note?: string): exceptionCenter.ExceptionRecord {
    const { r, o } = this.authorise(actor, id);
    const at = this.now();
    this.at(at, () => this.engine.step(id, TENANT, to, actor.sub, note));
    o.reopened = to === 'INVESTIGATING' ? o.reopened : false;
    this.log(o, actor.sub, to, at, note);
    return r;
  }

  /** A critical-class exception cannot be resolved without a stated verification (method and evidence reference); it then waits for a different verifier. */
  resolve(id: string, actor: Actor, verification?: { method: string; evidenceRef: string }, note?: string): exceptionCenter.ExceptionRecord {
    const { r, o } = this.authorise(actor, id);
    if (isCriticalClass(r.kind, r.severity) && (!verification || !verification.method?.trim() || !verification.evidenceRef?.trim())) {
      throw conflict('VERIFICATION_REQUIRED', 'A critical exception needs a verification method and evidence reference before it can be resolved');
    }
    const at = this.now();
    this.at(at, () => this.engine.step(id, TENANT, 'RESOLVED', actor.sub, note));
    o.reopened = false;
    o.verification = verification ? { method: verification.method.trim(), evidenceRef: verification.evidenceRef.trim(), by: actor.sub, at } : null;
    this.log(o, actor.sub, 'RESOLVED', at, note);
    return r;
  }

  /** Verifier must differ from the resolver (engine rule) and must be able to open the queue. */
  verify(id: string, actor: Actor, evidenceRef: string): exceptionCenter.ExceptionRecord {
    const { r, o } = this.authorise(actor, id);
    if (!evidenceRef?.trim()) throw conflict('VERIFICATION_REQUIRED', 'Verification evidence is required');
    const at = this.now();
    try { this.at(at, () => this.engine.step(id, TENANT, 'VERIFIED', actor.sub, evidenceRef.trim())); }
    catch (e) { if (e instanceof Error && e.message === 'VERIFIER_MUST_DIFFER_FROM_RESOLVER') throw forbidden('VERIFIER_MUST_DIFFER_FROM_RESOLVER', 'The verifier must differ from the resolver'); throw conflict('BAD_TRANSITION', e instanceof Error ? e.message : 'bad transition'); }
    this.log(o, actor.sub, 'VERIFIED', at, evidenceRef.trim());
    return r;
  }

  close(id: string, actor: Actor): exceptionCenter.ExceptionRecord {
    const { r, o } = this.authorise(actor, id);
    const at = this.now();
    try { this.at(at, () => this.engine.step(id, TENANT, 'CLOSED', actor.sub)); }
    catch (e) { throw conflict(e instanceof Error && e.message === 'CLOSE_NEEDS_VERIFICATION' ? 'VERIFICATION_REQUIRED' : 'BAD_TRANSITION', e instanceof Error ? e.message : 'bad transition'); }
    this.log(o, actor.sub, 'CLOSED', at);
    return r;
  }

  /** Time-boxed suppression with a written justification. Critical-class items cannot be suppressed. The item reappears on its own when the window ends. */
  suppress(id: string, actor: Actor, input: { justification: string; until: string }): exceptionCenter.ExceptionRecord {
    const { r, o } = this.authorise(actor, id);
    const j = (input.justification ?? '').trim();
    if (j.length < this.cfg.minJustificationChars) throw badRequest('JUSTIFICATION_REQUIRED', `A justification of at least ${this.cfg.minJustificationChars} characters is required`, { field: 'justification' });
    if (isCriticalClass(r.kind, r.severity)) throw forbidden('CRITICAL_CANNOT_BE_SUPPRESSED', 'A critical exception cannot be suppressed');
    const at = this.now(); const until = Date.parse(input.until);
    if (!Number.isFinite(until) || until <= Date.parse(at) || until - Date.parse(at) > this.cfg.maxSuppressionMs) throw badRequest('SUPPRESSION_WINDOW_INVALID', 'until must be in the future and within the maximum window', { field: 'until' });
    if (FINAL.has(r.state)) throw conflict('BAD_TRANSITION', 'Exception is already final');
    o.suppressed = { until: new Date(until).toISOString(), justification: j, by: actor.sub, at };
    this.log(o, actor.sub, 'SUPPRESSED_WITH_JUSTIFICATION', at, j);
    return r;
  }

  unsuppress(id: string, actor: Actor): void {
    const { o } = this.authorise(actor, id);
    if (!o.suppressed) return;
    o.suppressed = null; this.log(o, actor.sub, 'UNSUPPRESSED', this.now());
  }

  /** Escalate each open, unsuppressed item whose SLA elapsed one level, then restart its SLA. Never drops a record; stops at the configured top level. */
  escalate(): exceptionCenter.ExceptionRecord[] {
    const at = this.now(); const out: exceptionCenter.ExceptionRecord[] = [];
    for (const r of this.engine.list(TENANT)) {
      const o = this.over.get(r.id);
      if (!o || ['RESOLVED', 'VERIFIED', 'CLOSED', 'CANCELLED'].includes(r.state) || this.isSuppressed(o, at)) continue;
      if (Date.parse(r.slaDueAt) > Date.parse(at)) continue;
      r.escalationLevel = Math.min(r.escalationLevel + 1, this.cfg.maxEscalationLevel);
      r.slaDueAt = this.slaAt(r.severity, at);
      r.history.push({ at, actor: 'system', from: r.state, to: r.state, note: `escalated to level ${r.escalationLevel}` });
      out.push(r);
    }
    return out;
  }

  /** Related open exceptions share a group so one problem is worked once. Returns the group ids created or extended. */
  correlate(): string[] {
    const made: string[] = [];
    for (const g of CORRELATION_GROUPS) {
      const open = this.engine.list(TENANT).filter((r) => !FINAL.has(r.state) && g.queues.includes(this.over.get(r.id)?.queueId as QueueId));
      if (new Set(open.map((r) => this.over.get(r.id)!.queueId)).size >= 2) { this.engine.group(open.map((r) => r.id), TENANT, g.id); made.push(g.id); }
    }
    return made;
  }

  isSuppressed(o: Overlay, at: string): boolean { return !!o.suppressed && Date.parse(o.suppressed.until) > Date.parse(at); }

  /** Read model for one record; null when unknown. */
  view(id: string, at = this.now()) {
    const r = this.engine.get(id, TENANT); const o = this.over.get(id);
    if (!r || !o) return null;
    const suppressed = this.isSuppressed(o, at);
    const state: DisplayState = suppressed ? 'SUPPRESSED_WITH_JUSTIFICATION' : o.reopened ? 'REOPENED' : r.state;
    return {
      id: r.id, queueId: o.queueId, state, engineState: r.state, severity: r.severity, kind: r.kind, ownerSub: r.assigneeId, slaDueAt: r.slaDueAt,
      overdue: !['RESOLVED', 'VERIFIED', 'CLOSED', 'CANCELLED'].includes(r.state) && Date.parse(r.slaDueAt) <= Date.parse(at),
      escalationLevel: r.escalationLevel, groupId: r.groupId, reopenCount: o.reopenCount, occurrences: r.occurrences, cooldownRepeats: o.cooldownRepeats,
      awaitingVerification: r.state === 'RESOLVED', suppression: suppressed ? o.suppressed : null, audit: o.audit.slice(),
    };
  }
}

/** Correlation sets: when two or more of these queues carry open exceptions, they are treated as one problem. */
export const CORRELATION_GROUPS: ReadonlyArray<{ id: string; queues: readonly QueueId[] }> = [
  { id: 'integration-health', queues: ['outbox', 'flags', 'partners'] },
  { id: 'customer-impact', queues: ['support', 'resolution', 'leads'] },
  { id: 'clinical-safety', queues: ['safety', 'labHolds'] },
];

/** Escalation audience by level. Advisory routing data for the wire layer; nothing is notified from here. */
export function escalationTarget(level: number, q: QueueDef): string[] {
  if (level <= 0) return [];
  if (level === 1) return q.workspace === 'business' ? ['business_super_admin'] : q.workspace === 'marketplace' ? ['marketplace_super_admin'] : ['ops_admin'];
  return ['platform_owner'];
}

// ---------------------------------------------------------------------------------------------------------------------------------------------------------------
// Feeds
// ---------------------------------------------------------------------------------------------------------------------------------------------------------------

export const FEED_IDS = ['platform_owner', 'marketplace_leadership', 'business_leadership', 'finance', 'operations', 'security', 'regional'] as const;
export type FeedId = (typeof FEED_IDS)[number];

interface FeedDef { roles: readonly string[]; kinds?: readonly ExceptionKind[]; workspaces?: readonly QueueDef['workspace'][]; marketOnly?: boolean }

/** Who may open each feed, and which part of their visible queues it shows. Queue-level visibility is always applied on top (canSeeQueue). */
export const FEEDS: Readonly<Record<FeedId, FeedDef>> = {
  platform_owner: { roles: ['platform_owner'] },
  marketplace_leadership: { roles: ['marketplace_super_admin', 'platform_owner'], workspaces: ['marketplace', 'global'] },
  business_leadership: { roles: ['business_super_admin', 'platform_owner'], workspaces: ['business', 'global'] },
  finance: { roles: ['finance', 'platform_owner'], kinds: ['FINANCIAL'] },
  operations: { roles: ['ops_admin', 'super_admin', 'platform_owner', 'marketplace_super_admin', 'business_super_admin', 'kiorly_ops', 'kiorly_admin'] },
  security: { roles: ['platform_owner', 'super_admin', 'identity_provider_steward', 'identity_org_steward', 'identity_workforce_steward'], kinds: ['IDENTITY', 'SECURITY', 'INTEGRATION'] },
  regional: { roles: ['ops_admin', 'marketplace_super_admin', 'business_super_admin', 'platform_owner'], marketOnly: true },
};

export interface Viewer extends Actor { assignments?: readonly RoleAssignment[] | null }

export interface FeedItem {
  rank: number;
  queueId: QueueId;
  to: string;
  kind: ExceptionKind;
  severity: Severity;
  state: DisplayState;
  recordId: string | null;
  ownerSub: string | null;
  ownerGap: boolean;
  slaDueAt: string | null;
  overdue: boolean;
  domainDueAt: string | null;
  escalationLevel: number;
  reasons: RuleId[];
  count: number;
  caseRef: string | null;
  awaitingVerification: boolean;
  /** Advisory only. */
  nextAction: 'ASSIGN_OWNER' | 'OPEN_QUEUE' | 'VERIFY_RESOLUTION';
  automaticAction: false;
}

export interface FeedResult {
  feed: FeedId;
  generatedAt: string;
  status: 'DISABLED' | 'OK' | 'DEGRADED';
  /** True when the batch was not minted from the server board: nothing is stored and records are not consulted. */
  simulation: boolean;
  items: FeedItem[];
  suppressed: Array<{ queueId: QueueId; until: string; justification: string }>;
  degraded: Degraded[];
  /** Totals cover known sources only; when `complete` is false, `open` is a lower bound and must not be shown as the full number. */
  totals: { open: number; critical: number; overdue: number; awaitingVerification: number; complete: boolean };
  chart: Array<{ label: QueueId; kind: ExceptionKind; value: number | null; dataState: DataState }>;
  automaticActions: false;
}

export function feedQueues(feed: FeedId, viewer: Viewer): QueueDef[] {
  const f = FEEDS[feed];
  return QUEUE_DEFS.filter((q) => canSeeQueue(viewer.roles, q)
    && (!f.kinds || f.kinds.includes(QUEUE_KIND[q.id]))
    && (!f.workspaces || f.workspaces.includes(q.workspace))
    && (!f.marketOnly || q.market));
}

/**
 * Build one role feed. Pure over its inputs; reads (never writes) the lifecycle store.
 * Order of gates: flag, feed role, regional market, queue visibility, then facts. Counts, ranking and chart labels are computed after the visibility
 * filter, from the viewer's own facts only.
 */
/** Read side of a lifecycle store: the in-memory ExceptionLifecycle (simulation, tests) or the durable store (ControlCenterExceptionRecord). */
export type FeedRecordView = NonNullable<ReturnType<ExceptionLifecycle['view']>>;
export interface FeedStore { find(dedupeKey: string): { id: string } | undefined; view(id: string, at?: string): FeedRecordView | null }

export function buildFeed(args: { feed: FeedId; viewer: Viewer; batch: FactBatch; store: FeedStore; cfg?: RuleConfig; now: Date; enabled: boolean; env?: NodeJS.ProcessEnv }): FeedResult {
  const { feed, viewer, batch, store, now, enabled } = args; const cfg = args.cfg ?? DEFAULT_RULES;
  const empty = (status: FeedResult['status']): FeedResult => ({ feed, generatedAt: now.toISOString(), status, simulation: !isAuthoritative(batch), items: [], suppressed: [], degraded: [], totals: { open: 0, critical: 0, overdue: 0, awaitingVerification: 0, complete: status !== 'DISABLED' }, chart: [], automaticActions: false });
  if (!enabled) return empty('DISABLED');
  const def = FEEDS[feed];
  if (!def || !(def.roles.some((r) => viewer.roles.includes(r)) || isPlatformOwner(viewer.roles))) throw forbidden('FEED_FORBIDDEN', 'This feed is not available to the caller');
  if (def.marketOnly) {
    const allowed = resolveResourceMarkets({ roles: viewer.roles, assignments: viewer.assignments, requestedMarket: batch.market, env: args.env });
    if (!batch.market || !allowed.length) throw forbidden('FORBIDDEN_COUNTRY', 'Market not allowed for this principal', { market: batch.market ?? null });
  }
  const visible = feedQueues(feed, viewer);
  const authoritative = isAuthoritative(batch);
  const { candidates, degraded } = evaluate(batch, visible, cfg, now, { requireMarket: !!def.marketOnly });

  const items: Omit<FeedItem, 'rank'>[] = []; const suppressed: FeedResult['suppressed'] = [];
  for (const c of candidates) {
    const rec = authoritative ? store.find(c.dedupeKey) : undefined;
    const v = rec ? store.view(rec.id, now.toISOString()) : null;
    const live = v && !['CLOSED', 'CANCELLED'].includes(v.engineState) ? v : null;
    if (live?.state === 'SUPPRESSED_WITH_JUSTIFICATION' && live.suppression) { suppressed.push({ queueId: c.queueId, until: live.suppression.until, justification: live.suppression.justification }); continue; }
    const severity = live ? (SEV_RANK[live.severity] < SEV_RANK[c.severity] ? live.severity : c.severity) : c.severity;
    const ownerGap = c.unassigned !== null && c.unassigned > 0 && !live?.ownerSub;
    items.push({
      queueId: c.queueId, to: defOf(c.queueId).to, kind: c.kind, severity, state: live ? live.state : 'DETECTED', recordId: live?.id ?? null, ownerSub: live?.ownerSub ?? null, ownerGap,
      slaDueAt: live?.slaDueAt ?? null, overdue: live?.overdue ?? false, domainDueAt: c.domainDueAt, escalationLevel: live?.escalationLevel ?? 0, reasons: c.reasons, count: c.count,
      caseRef: c.caseRef, awaitingVerification: live?.awaitingVerification ?? false,
      nextAction: live?.awaitingVerification ? 'VERIFY_RESOLUTION' : ownerGap ? 'ASSIGN_OWNER' : 'OPEN_QUEUE', automaticAction: false,
    });
  }
  const order = new Map(QUEUE_DEFS.map((q, i) => [q.id, i] as const));
  items.sort((a, b) => SEV_RANK[a.severity] - SEV_RANK[b.severity] || Number(b.overdue) - Number(a.overdue)
    || (Date.parse(a.slaDueAt ?? '') || Infinity) - (Date.parse(b.slaDueAt ?? '') || Infinity) || b.count - a.count || (order.get(a.queueId) as number) - (order.get(b.queueId) as number));
  const ranked = items.map((it, i) => ({ rank: i + 1, ...it }));

  const dataState = new Map(degraded.map((d) => [d.queueId, d.dataState] as const));
  const chart: FeedResult['chart'] = visible.map((q) => {
    const it = ranked.find((x) => x.queueId === q.id);
    const ds = dataState.get(q.id) ?? 'OK';
    return { label: q.id, kind: QUEUE_KIND[q.id], value: ds === 'OK' ? (it?.count ?? 0) : null, dataState: ds };
  });
  return {
    feed, generatedAt: now.toISOString(), status: degraded.length ? 'DEGRADED' : 'OK', simulation: !authoritative, items: ranked, suppressed, degraded,
    totals: {
      open: ranked.length, critical: ranked.filter((i) => i.severity === 'CRITICAL').length, overdue: ranked.filter((i) => i.overdue).length,
      awaitingVerification: ranked.filter((i) => i.awaitingVerification).length, complete: degraded.length === 0,
    },
    chart, automaticActions: false,
  };
}
