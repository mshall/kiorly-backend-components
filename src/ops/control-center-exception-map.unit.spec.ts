import { describe, expect, it } from '@jest/globals';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { exceptionCenter } from '@kiorly/engines';
import { QUEUE_DEFS, type QueueId } from './ops-queue-board';
import {
  CORRELATION_GROUPS, DEFAULT_RULES, ExceptionLifecycle, FEED_IDS, QUEUE_KIND, buildFeed, escalationTarget, evaluate, factsFromBoard, resolveRules, simulationBatch,
  type Actor, type Candidate, type QueueFact, type Viewer,
} from './control-center-exception-map';

const NOW = Date.parse('2026-12-16T12:00:00.000Z');
const iso = (ms: number) => new Date(ms).toISOString();
const ago = (h: number) => iso(NOW - h * 3_600_000);
const H = 3_600_000;
const ALL = QUEUE_DEFS;
const noSla = { state: 'NO_SLA' as const, breached: 0, atRisk: 0, nextDueAt: null };
const fact = (id: QueueId, o: Partial<QueueFact> = {}): QueueFact => ({ id, state: 'ok', count: 0, oldestAt: null, owner: null, sla: noSla, ...o });

/** Hand-built fixture. Expected results below were worked out on paper from DEFAULT_RULES, not read back from the code. */
const FIXTURE: QueueFact[] = [
  fact('safety', { count: 2, oldestAt: ago(1), sla: { state: 'BREACHED', breached: 1, atRisk: 0, nextDueAt: ago(0.5) } }),
  fact('outbox', { count: 3, oldestAt: ago(2) }),
  fact('leads', { count: 10, oldestAt: ago(5), owner: { mine: 0, unassigned: 4 } }),
  fact('support', { count: 60, oldestAt: ago(1), owner: { mine: 0, unassigned: 0 } }),
  fact('partners', { count: 2, oldestAt: ago(80), marketFilter: 'applied' }),
  fact('labHolds', { count: 1, oldestAt: ago(25) }),
  fact('resolution', { count: 0 }),
  fact('identity', { count: 1, oldestAt: ago(73) }),
  fact('flags', { count: 1, oldestAt: ago(1) }),
];
const batch = (items = FIXTURE, at = NOW) => factsFromBoard({ generatedAt: iso(at), items });
const view = (roles: string[], sub = 'u1'): Viewer => ({ sub, roles });
const act = (roles: string[], sub: string): Actor => ({ sub, roles });
const run = (roles: string[], feed: (typeof FEED_IDS)[number], b = batch(), store = new ExceptionLifecycle(() => iso(NOW)), enabled = true, env?: NodeJS.ProcessEnv) =>
  buildFeed({ feed, viewer: view(roles), batch: b, store, now: new Date(NOW), enabled, env });

describe('queue to exception kind mapping', () => {
  it('maps all nine queues onto engine kinds, one taxonomy', () => {
    expect(QUEUE_KIND).toEqual({
      partners: 'REGISTRATION', leads: 'REGISTRATION', flags: 'INTEGRATION', outbox: 'INTEGRATION', safety: 'CLINICAL_WORKFLOW', labHolds: 'LAB_SAMPLE',
      support: 'COMMUNICATION', resolution: 'FINANCIAL', identity: 'IDENTITY',
    });
    expect(Object.keys(QUEUE_KIND).sort()).toEqual(QUEUE_DEFS.map((q) => q.id).sort());
    for (const k of Object.values(QUEUE_KIND)) expect(exceptionCenter.ROUTING[k]).toBeDefined();
  });
});

describe('deterministic rules over authoritative facts', () => {
  const { candidates, degraded } = evaluate(batch(), ALL, DEFAULT_RULES, new Date(NOW));
  const by = (q: QueueId) => candidates.find((c) => c.queueId === q);
  it('produces exactly the hand-computed severities and reasons', () => {
    expect(by('safety')).toMatchObject({ severity: 'CRITICAL', reasons: ['SLA_BREACHED', 'ANY_OPEN'], kind: 'CLINICAL_WORKFLOW', domainDueAt: ago(0.5) });
    expect(by('outbox')).toMatchObject({ severity: 'HIGH', reasons: ['ANY_OPEN'] });
    expect(by('labHolds')).toMatchObject({ severity: 'HIGH', reasons: ['AGED', 'ANY_OPEN'] });
    expect(by('leads')).toMatchObject({ severity: 'MEDIUM', reasons: ['UNASSIGNED_AGED'], unassigned: 4 });
    expect(by('support')).toMatchObject({ severity: 'MEDIUM', reasons: ['BACKLOG'] });
    expect(by('identity')).toMatchObject({ severity: 'MEDIUM', reasons: ['AGED'] });
    expect(by('partners')).toMatchObject({ severity: 'LOW', reasons: ['AGED'] });
    expect(candidates.map((c) => c.queueId).sort()).toEqual(['identity', 'labHolds', 'leads', 'outbox', 'partners', 'safety', 'support']);
  });
  it('a measured zero is a real zero (no exception, no degraded entry); a queue below every threshold is quiet', () => {
    expect(by('resolution')).toBeUndefined(); expect(by('flags')).toBeUndefined();
    expect(degraded).toEqual([]);
  });
  it('threshold boundaries are inclusive', () => {
    const at = (f: QueueFact) => evaluate(batch([f]), ALL.filter((q) => q.id === f.id), DEFAULT_RULES, new Date(NOW)).candidates;
    expect(at(fact('leads', { count: 1, oldestAt: iso(NOW - 4 * H), owner: { mine: 0, unassigned: 1 } }))).toHaveLength(1);
    expect(at(fact('leads', { count: 1, oldestAt: iso(NOW - 4 * H + 1), owner: { mine: 0, unassigned: 1 } }))).toHaveLength(0);
    expect(at(fact('support', { count: 50 }))).toHaveLength(1);
    expect(at(fact('support', { count: 49 }))).toHaveLength(0);
    expect(at(fact('partners', { count: 1, oldestAt: iso(NOW - 72 * H) }))).toHaveLength(1);
  });
  it('SLA at risk alone is MEDIUM; an unassigned rule never fires on a queue that records no owner', () => {
    const r = evaluate(batch([fact('resolution', { count: 1, sla: { state: 'AT_RISK', breached: 0, atRisk: 1, nextDueAt: ago(-0.5) } })]), ALL.filter((q) => q.id === 'resolution'), DEFAULT_RULES, new Date(NOW));
    expect(r.candidates[0]).toMatchObject({ severity: 'MEDIUM', reasons: ['SLA_AT_RISK'], unassigned: null });
    const o = evaluate(batch([fact('outbox', { count: 1, oldestAt: ago(10), owner: { mine: 0, unassigned: 1 } })]), ALL.filter((q) => q.id === 'outbox'), DEFAULT_RULES, new Date(NOW));
    expect(o.candidates[0].reasons).toEqual(['ANY_OPEN']);
  });
  it('is deterministic and configurable; bad configuration is refused', () => {
    expect(evaluate(batch(), ALL, DEFAULT_RULES, new Date(NOW))).toEqual({ candidates, degraded });
    const cfg = resolveRules({ queues: { flags: { anyOpen: 'LOW' } } });
    expect(evaluate(batch(), ALL, cfg, new Date(NOW)).candidates.find((c) => c.queueId === 'flags')).toMatchObject({ severity: 'LOW', reasons: ['ANY_OPEN'] });
    expect(DEFAULT_RULES.queues.flags.anyOpen).toBeNull();
    expect(() => resolveRules({ queues: { nope: {} as never } as never })).toThrow(expect.objectContaining({ code: 'RULE_INVALID' }));
    expect(() => resolveRules({ queues: { flags: { anyOpen: 'URGENT' as never } } })).toThrow(expect.objectContaining({ code: 'RULE_INVALID' }));
  });
});

describe('missing sources are degraded, never zero or inactive', () => {
  const only = (id: QueueId) => ALL.filter((q) => q.id === id);
  it('unavailable, disabled, null count, missing fact and stale batch each degrade with a distinct reason', () => {
    const d = (f: QueueFact | null, id: QueueId, b = batch(f ? [f] : [])) => evaluate(b, only(id), DEFAULT_RULES, new Date(NOW));
    expect(d(fact('outbox', { state: 'unavailable', count: null }), 'outbox').degraded).toEqual([{ queueId: 'outbox', dataState: 'UNAVAILABLE', reason: 'SOURCE_UNAVAILABLE' }]);
    expect(d(fact('support', { state: 'disabled', count: null }), 'support').degraded).toEqual([{ queueId: 'support', dataState: 'ACTIVITY_UNKNOWN', reason: 'FEATURE_DISABLED' }]);
    expect(d(fact('flags', { count: null }), 'flags').degraded[0]).toMatchObject({ dataState: 'ACTIVITY_UNKNOWN', reason: 'NO_COUNT' });
    expect(d(null, 'identity').degraded[0]).toMatchObject({ dataState: 'ACTIVITY_UNKNOWN', reason: 'MISSING_FACT' });
    expect(d(fact('outbox', { count: 9 }), 'outbox', batch([fact('outbox', { count: 9 })], NOW - 15 * 60_000 - 1)).degraded[0]).toMatchObject({ reason: 'STALE_FACTS' });
    expect(d(fact('outbox', { count: 9 }), 'outbox', batch([fact('outbox', { count: 9 })], NOW - 15 * 60_000)).candidates).toHaveLength(1);
  });
  it('the feed reports DEGRADED, a null chart value, an incomplete total, and no exception for the unknown queue', () => {
    const items = FIXTURE.map((f) => (f.id === 'outbox' ? fact('outbox', { state: 'unavailable', count: null }) : f));
    const r = run(['platform_owner'], 'platform_owner', batch(items));
    expect(r.status).toBe('DEGRADED');
    expect(r.chart.find((c) => c.label === 'outbox')).toEqual({ label: 'outbox', kind: 'INTEGRATION', value: null, dataState: 'UNAVAILABLE' });
    expect(r.chart.find((c) => c.label === 'resolution')).toMatchObject({ value: 0, dataState: 'OK' });
    expect(r.totals.complete).toBe(false);
    expect(r.items.some((i) => i.queueId === 'outbox')).toBe(false);
  });
});

describe('authoritative versus client-supplied facts', () => {
  it('a client batch, or a copy of a server batch, is simulation only: not stored, not read against records', () => {
    const store = new ExceptionLifecycle(() => iso(NOW));
    const c = evaluate(batch(), ALL, DEFAULT_RULES, new Date(NOW)).candidates[0];
    expect(store.observe(c, iso(NOW), 'SIMULATION')).toEqual({ status: 'IGNORED_SIMULATION' });
    expect(store.find(c.dedupeKey)).toBeUndefined();
    const real = batch();
    store.observe(c, iso(NOW));
    const forged = { ...real, provenance: 'AUTHORITATIVE' as const };
    const spoofed = JSON.parse(JSON.stringify(real));
    for (const b of [simulationBatch(iso(NOW), FIXTURE), forged, spoofed]) {
      const r = buildFeed({ feed: 'platform_owner', viewer: view(['platform_owner']), batch: b, store, now: new Date(NOW), enabled: true });
      expect(r.simulation).toBe(true);
      expect(r.items.every((i) => i.recordId === null && i.state === 'DETECTED')).toBe(true);
    }
    expect(buildFeed({ feed: 'platform_owner', viewer: view(['platform_owner']), batch: real, store, now: new Date(NOW), enabled: true }).simulation).toBe(false);
  });
});

describe('dedup, late and duplicate events, correlation', () => {
  const T = NOW;
  const cand = (q: QueueId, sev: Candidate['severity']): Candidate => ({ queueId: q, kind: QUEUE_KIND[q], severity: sev, dedupeKey: `cc:queue:${q}`, reasons: ['ANY_OPEN'], count: 1, oldestAt: null, unassigned: null, domainDueAt: null, caseRef: null });
  it('one record per queue; repeat observations are counted; an identical observation is idempotent; an older one is ignored', () => {
    const s = new ExceptionLifecycle(() => iso(T));
    const a = s.observe(cand('outbox', 'HIGH'), iso(T));
    expect(a.status).toBe('RAISED');
    expect(s.observe(cand('outbox', 'HIGH'), iso(T + 60_000))).toMatchObject({ status: 'DEDUPED', id: a.id });
    expect(s.observe(cand('outbox', 'HIGH'), iso(T + 60_000))).toMatchObject({ status: 'IGNORED_DUPLICATE' });
    expect(s.observe(cand('outbox', 'HIGH'), iso(T - 60_000))).toMatchObject({ status: 'IGNORED_LATE', id: a.id });
    expect(s.view(a.id!)).toMatchObject({ occurrences: 2, state: 'CLASSIFIED' });
  });
  it('a later, higher severity raises the record severity and restarts its SLA from that observation', () => {
    const s = new ExceptionLifecycle(() => iso(T));
    const a = s.observe(cand('support', 'MEDIUM'), iso(T));
    expect(s.view(a.id!)!.slaDueAt).toBe(iso(T + 24 * H));
    s.observe(cand('support', 'HIGH'), iso(T + 3_600_000));
    expect(s.view(a.id!)).toMatchObject({ severity: 'HIGH', slaDueAt: iso(T + 3_600_000 + 4 * H) });
  });
  it('correlates open exceptions from two or more queues of one group, and not a single one', () => {
    const s = new ExceptionLifecycle(() => iso(T));
    const a = s.observe(cand('outbox', 'HIGH'), iso(T));
    expect(s.correlate()).toEqual([]);
    const b = s.observe(cand('flags', 'LOW'), iso(T));
    expect(s.correlate()).toEqual(['integration-health']);
    expect(s.view(a.id!)!.groupId).toBe('integration-health');
    expect(s.view(b.id!)!.groupId).toBe('integration-health');
    expect(CORRELATION_GROUPS.flatMap((g) => g.queues).every((q) => QUEUE_DEFS.some((d) => d.id === q))).toBe(true);
  });
});

describe('lifecycle: ownership, verification, reopen, cooldown, suppression', () => {
  let clock = NOW; const store = () => { clock = NOW; return new ExceptionLifecycle(() => iso(clock)); };
  const cand = (q: QueueId, sev: Candidate['severity']): Candidate => ({ queueId: q, kind: QUEUE_KIND[q], severity: sev, dedupeKey: `cc:queue:${q}`, reasons: ['ANY_OPEN'], count: 1, oldestAt: null, unassigned: null, domainDueAt: null, caseRef: 'case-1' });
  const ops = act(['ops_admin'], 'ops-1'); const ops2 = act(['ops_admin'], 'ops-2');

  it('ownership: assignee must be able to open the queue; actor must too', () => {
    const s = store(); const id = s.observe(cand('safety', 'CRITICAL'), iso(clock)).id!;
    expect(() => s.assign(id, ops, act(['support'], 'sup-1'))).toThrow(expect.objectContaining({ code: 'ASSIGNEE_NOT_QUALIFIED' }));
    expect(() => s.assign(id, act(['finance'], 'fin-1'), ops)).toThrow(expect.objectContaining({ code: 'EXCEPTION_FORBIDDEN' }));
    s.assign(id, ops, ops2);
    expect(s.view(id)).toMatchObject({ ownerSub: 'ops-2', state: 'ASSIGNED' });
  });

  it('a critical exception cannot be resolved without verification and cannot be closed without a different verifier', () => {
    const s = store(); const id = s.observe(cand('safety', 'CRITICAL'), iso(clock)).id!;
    s.assign(id, ops, ops); s.advance(id, ops, 'INVESTIGATING');
    expect(() => s.resolve(id, ops)).toThrow(expect.objectContaining({ code: 'VERIFICATION_REQUIRED' }));
    expect(() => s.resolve(id, ops, { method: 'recount', evidenceRef: ' ' })).toThrow(expect.objectContaining({ code: 'VERIFICATION_REQUIRED' }));
    expect(s.view(id)!.engineState).toBe('INVESTIGATING');
    s.resolve(id, ops, { method: 'alert delivered and acknowledged', evidenceRef: 'audit:123' });
    expect(s.view(id)).toMatchObject({ engineState: 'RESOLVED', awaitingVerification: true });
    // still counted as open in the feed until verified
    const f = buildFeed({ feed: 'operations', viewer: view(['ops_admin']), batch: batch(), store: s, now: new Date(NOW), enabled: true });
    expect(f.items.find((i) => i.queueId === 'safety')).toMatchObject({ awaitingVerification: true, nextAction: 'VERIFY_RESOLUTION' });
    expect(f.totals.awaitingVerification).toBe(1);
    expect(() => s.close(id, ops)).toThrow(expect.objectContaining({ code: 'VERIFICATION_REQUIRED' }));
    expect(() => s.verify(id, ops, 'audit:124')).toThrow(expect.objectContaining({ code: 'VERIFIER_MUST_DIFFER_FROM_RESOLVER' }));
    expect(() => s.verify(id, ops2, '')).toThrow(expect.objectContaining({ code: 'VERIFICATION_REQUIRED' }));
    s.verify(id, ops2, 'audit:124'); s.close(id, ops2);
    expect(s.view(id)!.engineState).toBe('CLOSED');
  });

  it('REOPENED: a critical item recurring after verification reopens immediately (no cooldown)', () => {
    const s = store(); const id = s.observe(cand('safety', 'CRITICAL'), iso(clock)).id!;
    s.assign(id, ops, ops); s.advance(id, ops, 'INVESTIGATING'); s.resolve(id, ops, { method: 'm', evidenceRef: 'e' }); clock += 60_000; s.verify(id, ops2, 'e2');
    clock += 60_000;
    expect(s.observe(cand('safety', 'CRITICAL'), iso(clock))).toMatchObject({ status: 'REOPENED', id });
    expect(s.view(id)).toMatchObject({ state: 'REOPENED', engineState: 'INVESTIGATING', reopenCount: 1, awaitingVerification: false });
  });

  it('cooldown: a non-critical repeat inside the window is counted; after it, the item reopens', () => {
    const s = store(); const id = s.observe(cand('partners', 'LOW'), iso(clock)).id!;
    s.assign(id, ops, ops); s.advance(id, ops, 'INVESTIGATING'); s.resolve(id, ops); clock += 60_000; s.verify(id, ops2, 'e');
    const verifiedAt = clock;
    expect(s.observe(cand('partners', 'LOW'), iso(verifiedAt + 24 * H - 1))).toMatchObject({ status: 'COOLDOWN', id });
    expect(s.view(id)).toMatchObject({ engineState: 'VERIFIED', cooldownRepeats: 1 });
    expect(s.observe(cand('partners', 'LOW'), iso(verifiedAt + 24 * H))).toMatchObject({ status: 'REOPENED', id });
    expect(s.view(id)!.state).toBe('REOPENED');
  });

  it('SUPPRESSED_WITH_JUSTIFICATION: written, time-boxed, hidden from the open ranking, listed separately, reappears on expiry; critical-class is refused', () => {
    const s = store(); const id = s.observe(cand('partners', 'LOW'), iso(clock)).id!;
    expect(() => s.suppress(id, ops, { justification: 'too short', until: iso(NOW + H) })).toThrow(expect.objectContaining({ code: 'JUSTIFICATION_REQUIRED' }));
    expect(() => s.suppress(id, ops, { justification: 'Known onboarding batch, reviewed with regional lead', until: iso(NOW - 1) })).toThrow(expect.objectContaining({ code: 'SUPPRESSION_WINDOW_INVALID' }));
    expect(() => s.suppress(id, ops, { justification: 'Known onboarding batch, reviewed with regional lead', until: iso(NOW + 30 * 24 * H + 1) })).toThrow(expect.objectContaining({ code: 'SUPPRESSION_WINDOW_INVALID' }));
    s.suppress(id, ops, { justification: 'Known onboarding batch, reviewed with regional lead', until: iso(NOW + 2 * H) });
    const mk = (at: number) => buildFeed({ feed: 'operations', viewer: view(['ops_admin']), batch: batch(FIXTURE, at), store: s, now: new Date(at), enabled: true });
    let f = mk(NOW + 60_000);
    expect(f.items.some((i) => i.queueId === 'partners')).toBe(false);
    expect(f.suppressed).toEqual([{ queueId: 'partners', until: iso(NOW + 2 * H), justification: 'Known onboarding batch, reviewed with regional lead' }]);
    expect(s.observe(cand('partners', 'LOW'), iso(NOW + 60_000))).toMatchObject({ status: 'SUPPRESSED' });
    f = mk(NOW + 2 * H);
    expect(f.items.find((i) => i.queueId === 'partners')).toMatchObject({ state: 'CLASSIFIED' });
    expect(f.suppressed).toEqual([]);
    const crit = s.observe(cand('safety', 'CRITICAL'), iso(NOW)).id!;
    expect(() => s.suppress(crit, ops, { justification: 'Known onboarding batch, reviewed with regional lead', until: iso(NOW + H) })).toThrow(expect.objectContaining({ code: 'CRITICAL_CANNOT_BE_SUPPRESSED' }));
    const lab = s.observe(cand('labHolds', 'LOW'), iso(NOW)).id!; // clinical-sensitive kind: critical-class at any severity
    expect(() => s.suppress(lab, act(['super_admin'], 'sa'), { justification: 'Known onboarding batch, reviewed with regional lead', until: iso(NOW + H) })).toThrow(expect.objectContaining({ code: 'CRITICAL_CANNOT_BE_SUPPRESSED' }));
  });
});

describe('SLA and escalation timing', () => {
  const cand = (q: QueueId, sev: Candidate['severity']): Candidate => ({ queueId: q, kind: QUEUE_KIND[q], severity: sev, dedupeKey: `cc:queue:${q}`, reasons: ['ANY_OPEN'], count: 1, oldestAt: null, unassigned: null, domainDueAt: null, caseRef: null });
  it('SLA hours by severity match the engine table, and escalate one level each time the SLA elapses, capped at 3', () => {
    let clock = NOW; const s = new ExceptionLifecycle(() => iso(clock));
    const crit = s.observe(cand('safety', 'CRITICAL'), iso(NOW)).id!; const high = s.observe(cand('outbox', 'HIGH'), iso(NOW)).id!;
    const med = s.observe(cand('support', 'MEDIUM'), iso(NOW)).id!; const low = s.observe(cand('partners', 'LOW'), iso(NOW)).id!;
    expect([crit, high, med, low].map((i) => s.view(i)!.slaDueAt)).toEqual([iso(NOW + H), iso(NOW + 4 * H), iso(NOW + 24 * H), iso(NOW + 72 * H)]);
    const engine = new exceptionCenter.ExceptionCenter(() => iso(NOW));
    for (const sev of ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const) expect(engine.raise({ tenant: 't', product: 'p', kind: 'DATA_QUALITY', severity: sev, dedupeKey: sev, summary: 's' }).record.slaDueAt).toBe(iso(NOW + DEFAULT_RULES.slaHours[sev] * H));
    clock = NOW + H - 1; expect(s.escalate()).toEqual([]);
    clock = NOW + H; expect(s.escalate().map((r) => r.id)).toEqual([crit]);
    expect(s.view(crit)).toMatchObject({ escalationLevel: 1, slaDueAt: iso(NOW + 2 * H) });
    clock = NOW + 2 * H - 1; expect(s.escalate()).toEqual([]);
    clock = NOW + 2 * H; s.escalate(); expect(s.view(crit)!.escalationLevel).toBe(2);
    clock = NOW + 3 * H; s.escalate(); expect(s.view(crit)!.escalationLevel).toBe(3);
    clock = NOW + 4 * H; expect(s.escalate().map((r) => r.id).sort()).toEqual([crit, high].sort());
    expect(s.view(crit)!.escalationLevel).toBe(3);
    expect(s.view(high)!.escalationLevel).toBe(1);
    expect(s.view(med)!.escalationLevel).toBe(0);
    expect(s.view(crit)!.overdue).toBe(false);
  });
  it('resolved and suppressed items are not escalated; escalation targets climb to the platform owner', () => {
    let clock = NOW; const s = new ExceptionLifecycle(() => iso(clock));
    const ops = act(['ops_admin'], 'o1'); const ops2 = act(['ops_admin'], 'o2');
    const a = s.observe(cand('partners', 'LOW'), iso(NOW)).id!; const b = s.observe(cand('support', 'MEDIUM'), iso(NOW)).id!;
    s.suppress(a, ops, { justification: 'Planned maintenance window agreed in change record', until: iso(NOW + 100 * H) });
    s.assign(b, ops, ops); s.advance(b, ops, 'INVESTIGATING'); s.resolve(b, ops); void ops2;
    clock = NOW + 80 * H; expect(s.escalate()).toEqual([]);
    const def = (q: QueueId) => QUEUE_DEFS.find((d) => d.id === q)!;
    expect(escalationTarget(0, def('safety'))).toEqual([]);
    expect(escalationTarget(1, def('safety'))).toEqual(['marketplace_super_admin']);
    expect(escalationTarget(1, def('leads'))).toEqual(['business_super_admin']);
    expect(escalationTarget(1, def('outbox'))).toEqual(['ops_admin']);
    expect(escalationTarget(2, def('leads'))).toEqual(['platform_owner']);
  });
  it('a missing domain deadline stays null: no SLA is invented from the severity', () => {
    const r = run(['platform_owner'], 'platform_owner');
    expect(r.items.find((i) => i.queueId === 'outbox')!.domainDueAt).toBeNull();
    expect(r.items.find((i) => i.queueId === 'safety')!.domainDueAt).toBe(ago(0.5));
  });
});

describe('role feeds: negative authorization, no leak through counts, ranking or chart labels', () => {
  const visibleIds = (r: ReturnType<typeof run>) => r.chart.map((c) => c.label).sort();
  it('ranking is by severity, then overdue, then SLA, then count, then queue order (hand-computed)', () => {
    const r = run(['platform_owner'], 'platform_owner');
    expect(r.items.map((i) => i.queueId)).toEqual(['safety', 'outbox', 'labHolds', 'support', 'leads', 'identity', 'partners']);
    expect(r.items.map((i) => i.rank)).toEqual([1, 2, 3, 4, 5, 6, 7]);
    expect(r.totals).toEqual({ open: 7, critical: 1, overdue: 0, awaitingVerification: 0, complete: true });
    expect(visibleIds(r)).toEqual(QUEUE_DEFS.map((q) => q.id).sort());
  });
  it('operations admin: only the seven queues its domain routes open; hidden queues change nothing, even when alarming', () => {
    const base = run(['ops_admin'], 'operations');
    expect(visibleIds(base)).toEqual(['flags', 'leads', 'outbox', 'partners', 'resolution', 'safety', 'support']);
    const noisy = FIXTURE.map((f) => (f.id === 'labHolds' ? fact('labHolds', { count: 999, oldestAt: ago(500), sla: { state: 'BREACHED', breached: 9, atRisk: 0, nextDueAt: null } })
      : f.id === 'identity' ? fact('identity', { state: 'unavailable', count: null }) : f));
    const other = run(['ops_admin'], 'operations', batch(noisy));
    expect({ ...other, generatedAt: '' }).toEqual({ ...base, generatedAt: '' });
    expect(JSON.stringify(other)).not.toMatch(/labHolds|identity|LAB_SAMPLE|IDENTITY/);
    expect(other.totals.complete).toBe(true);
  });
  it('finance sees only its resolution lane; other feeds are refused', () => {
    const r = run(['finance'], 'finance');
    expect(visibleIds(r)).toEqual(['resolution']);
    for (const f of FEED_IDS.filter((x) => x !== 'finance')) expect(() => run(['finance'], f)).toThrow(expect.objectContaining({ code: expect.stringMatching(/FEED_FORBIDDEN|FORBIDDEN_COUNTRY/) }));
  });
  it('support and roles outside operations are refused every feed; the platform_owner feed needs that role', () => {
    for (const roles of [['support'], ['marketing'], ['patient'], []]) for (const f of FEED_IDS) expect(() => run(roles, f)).toThrow(expect.objectContaining({ code: expect.stringMatching(/FEED_FORBIDDEN|FORBIDDEN_COUNTRY/) }));
    expect(() => run(['ops_admin'], 'platform_owner')).toThrow(expect.objectContaining({ code: 'FEED_FORBIDDEN' }));
  });
  it('identity steward: security feed shows identity work only', () => {
    const r = run(['identity_org_steward'], 'security');
    expect(visibleIds(r)).toEqual(['identity']);
    expect(r.items.map((i) => i.queueId)).toEqual(['identity']);
    expect(() => run(['identity_org_steward'], 'operations')).toThrow(expect.objectContaining({ code: 'FEED_FORBIDDEN' }));
  });
  it('product leaders never see the other product workspace', () => {
    expect(() => run(['marketplace_super_admin'], 'business_leadership')).toThrow(expect.objectContaining({ code: 'FEED_FORBIDDEN' }));
    expect(() => run(['business_super_admin'], 'marketplace_leadership')).toThrow(expect.objectContaining({ code: 'FEED_FORBIDDEN' }));
    const m = visibleIds(run(['marketplace_super_admin'], 'marketplace_leadership'));
    for (const q of ['partners', 'leads', 'labHolds']) expect(m).not.toContain(q);
    expect(m).toEqual(expect.arrayContaining(['safety', 'resolution']));
    const b = visibleIds(run(['business_super_admin'], 'business_leadership'));
    for (const q of ['safety', 'resolution']) expect(b).not.toContain(q);
    expect(b).toEqual(expect.arrayContaining(['partners', 'leads', 'labHolds']));
  });
  it('flag OFF: nothing is returned, whoever asks', () => {
    const r = run(['platform_owner'], 'platform_owner', batch(), undefined, false);
    expect(r).toMatchObject({ status: 'DISABLED', items: [], chart: [], degraded: [] });
  });
  it('regional feed: needs an allowed market and a market-attributed fact; queues without a market are out', () => {
    const env = { CONTROL_CENTER_MARKETS: 'EG,SA' };
    const items: QueueFact[] = FIXTURE.map((f): QueueFact => (f.id === 'partners' || f.id === 'leads' || f.id === 'support' ? { ...f, marketFilter: 'applied' as const } : { ...f, marketFilter: 'not_supported' as const }));
    const mk = (market: string | undefined, its = items) => buildFeed({ feed: 'regional', viewer: view(['ops_admin']), batch: factsFromBoard({ generatedAt: iso(NOW), filters: { market }, items: its }), store: new ExceptionLifecycle(() => iso(NOW)), now: new Date(NOW), enabled: true, env });
    const ok = mk('EG');
    expect(visibleIds(ok)).toEqual(['leads', 'partners', 'support']);
    expect(ok.items.map((i) => i.queueId)).toEqual(['support', 'leads', 'partners']);
    expect(() => mk('SA')).toThrow(expect.objectContaining({ code: 'FORBIDDEN_COUNTRY' }));
    expect(() => mk(undefined)).toThrow(expect.objectContaining({ code: 'FORBIDDEN_COUNTRY' }));
    const unattributed = mk('EG', items.map((f): QueueFact => (f.id === 'support' ? { ...f, marketFilter: null } : f)));
    expect(unattributed.degraded).toEqual([{ queueId: 'support', dataState: 'ACTIVITY_UNKNOWN', reason: 'MARKET_NOT_ATTRIBUTABLE' }]);
    expect(() => buildFeed({ feed: 'regional', viewer: view(['finance']), batch: batch(), store: new ExceptionLifecycle(() => iso(NOW)), now: new Date(NOW), enabled: true, env })).toThrow(expect.objectContaining({ code: 'FEED_FORBIDDEN' }));
  });
  it('no automatic action anywhere: items and results say so, and the module has no I/O, no case creation and no legacy brand word', () => {
    const r = run(['platform_owner'], 'platform_owner');
    expect(r.automaticActions).toBe(false);
    expect(r.items.every((i) => i.automaticAction === false && ['ASSIGN_OWNER', 'OPEN_QUEUE', 'VERIFY_RESOLUTION'].includes(i.nextAction))).toBe(true);
    const src = readFileSync(join(__dirname, 'control-center-exception-map.ts'), 'utf8');
    expect(src).not.toMatch(/prisma|fetch\(|axios|\.create\(|\.update\(|\.delete\(|process\.env\./i);
    expect(src).not.toMatch(new RegExp(['kio', 'rex'].join(''), 'i'));
  });
});
