import { ERROR_CATALOGUE, PassportSdkError, isRetryable, retryDelayMs } from './errors';
import { OPERATIONS, OPERATION_IDS, operationList, toOpenApi } from './operations';
import { paginate, decodeCursor } from './pagination';
import { SDK_EVENTS } from './events';
import { signWebhook, verifyWebhook } from './webhooks';
import { MemoryIdempotencyStore, withIdempotency, stableStringify } from './idempotency';
import { validate } from './schema';
import { upgradeLegacy } from './server';
import { rejectClientAuthority, visibleOperationsHint, authorizeOperation, deriveTrustedContext } from './context';
import { t, missingKeys, BASE_GUIDE } from './guides';

describe('SDK contracts', () => {
  it('declares 14 operations, mutating ones need an idempotency key, only documents and payments are conditional', () => {
    expect(OPERATION_IDS).toHaveLength(14);
    for (const o of operationList()) { if (o.mutating) expect(o.idempotency).toBe('required'); expect(o.errors).toContain('UNSUPPORTED_BY_PRODUCT'); expect(o.audit).toMatch(/^passport\.sdk\./); }
    expect(operationList().filter((o) => o.conditional).map((o) => o.id).sort()).toEqual(['releaseDocument', 'requestDocument', 'requestPayment']);
    expect(OPERATIONS.lookupPatient.paginated).toBe(true);
  });
  it('generates an OpenAPI 3.1 document from the same definitions, with the typed error body', () => {
    const o = toOpenApi() as { openapi: string; paths: Record<string, Record<string, { operationId: string; parameters: { name: string }[] }>> };
    expect(o.openapi).toBe('3.1.0'); expect(Object.values(o.paths).flatMap((p) => Object.values(p)).map((x) => x.operationId).sort()).toEqual([...OPERATION_IDS].sort());
    expect(o.paths['/passport-sdk/v1/patients'].post.parameters.map((p) => p.name)).toContain('Idempotency-Key');
  });
  it('every SDK event has a schema version and a payload that carries no contact or clinical field', () => {
    for (const e of Object.values(SDK_EVENTS)) { expect(e.schemaVersion).toBe('1'); expect(Object.keys(e.payload).join()).not.toMatch(/name|phone|email|diagnos|result|amount/i); }
  });
  it('the catalogue gives every error a status and retry guidance; backoff honours Retry-After and stops at the limit', () => {
    for (const [c, d] of Object.entries(ERROR_CATALOGUE)) { expect(d.status).toBeGreaterThanOrEqual(400); expect(d.retry.mode).toBeTruthy(); expect(c).toMatch(/^[A-Z_]+$/); }
    const e = new PassportSdkError('RATE_LIMITED'); expect(isRetryable(e)).toBe(true);
    expect(retryDelayMs(e, 1, () => 0.5, 3000)).toBe(3000); expect(retryDelayMs(e, 2, () => 1)).toBeLessThanOrEqual(2000); expect(retryDelayMs(e, 7)).toBeNull();
    expect(isRetryable(new PassportSdkError('FORBIDDEN'))).toBe(false); expect(PassportSdkError.fromBody(e.toBody()).code).toBe('RATE_LIMITED'); expect(PassportSdkError.fromBody({ junk: 1 }).code).toBe('INTERNAL');
  });
  it('webhook verification is constant-shape and strict about header format', () => {
    const body = '{"a":1}'; const h = signWebhook('s', body, 1_800_000_000_000);
    verifyWebhook({ secrets: ['s'], header: h, rawBody: body, nowMs: 1_800_000_000_000 });
    for (const bad of [undefined, '', 't=1', 'v1=' + 'a'.repeat(64)]) expect(() => verifyWebhook({ secrets: ['s'], header: bad, rawBody: body, nowMs: 1_800_000_000_000 })).toThrow(PassportSdkError);
    expect(() => verifyWebhook({ secrets: [], header: h, rawBody: body, nowMs: 1_800_000_000_000 })).toThrow();
  });
  it('pagination is stable, bounded and rejects forged cursors', () => {
    const rows = Array.from({ length: 7 }, (_, i) => ({ id: `r${i}`, k: 'x' })); const a = paginate(rows, (r) => r.k, undefined, 3); const b = paginate(rows, (r) => r.k, a.nextCursor, 3); const c = paginate(rows, (r) => r.k, b.nextCursor, 3);
    expect([...a.items, ...b.items, ...c.items].map((r) => r.id)).toEqual(rows.map((r) => r.id)); expect(c.nextCursor).toBeUndefined(); expect(paginate(rows, (r) => r.k, undefined, 9999).items).toHaveLength(7);
    expect(() => decodeCursor('###')).toThrow(PassportSdkError);
  });
  it('idempotency: concurrent duplicate is IN_PROGRESS, failure frees the key, key format enforced', async () => {
    const s = new MemoryIdempotencyStore(); let release!: () => void; const gate = new Promise<void>((r) => { release = r; });
    const first = withIdempotency(s, { orgRef: 'o', op: 'x', key: 'k'.repeat(20), body: { a: 1 }, required: true }, async () => { await gate; return 1; });
    await expect(withIdempotency(s, { orgRef: 'o', op: 'x', key: 'k'.repeat(20), body: { a: 1 }, required: true }, async () => 2)).rejects.toMatchObject({ code: 'IDEMPOTENCY_IN_PROGRESS' });
    release(); expect(await first).toBe(1);
    await expect(withIdempotency(s, { orgRef: 'o', op: 'y', key: 'f'.repeat(20), body: {}, required: true }, async () => { throw new Error('boom'); })).rejects.toThrow('boom');
    expect(await withIdempotency(s, { orgRef: 'o', op: 'y', key: 'f'.repeat(20), body: {}, required: true }, async () => 7)).toBe(7);
    await expect(withIdempotency(s, { orgRef: 'o', op: 'y', key: 'short', body: {}, required: true }, async () => 1)).rejects.toMatchObject({ code: 'VALIDATION_FAILED' });
    expect(stableStringify({ b: 1, a: [2, { d: 1, c: 2 }] })).toBe(stableStringify({ a: [2, { c: 2, d: 1 }], b: 1 }));
  });
  it('schema validation rejects unknown fields, bad enums, lengths and date formats', () => {
    const v = validate(OPERATIONS.registerPatient.request, { name: 'x'.repeat(200), serviceContext: 'NOPE', birthDate: '12/12/2000', extra: 1 });
    expect(v.map((x) => x.path).sort()).toEqual(['birthDate', 'extra', 'name', 'serviceContext']);
  });
  it('legacy upgrade maps deprecated fields without overwriting the new one', () => {
    expect(upgradeLegacy('lookupPatient', { phone: '+2010000' })).toEqual({ identifier: { phone: '+2010000' } });
    expect(upgradeLegacy('lookupPatient', { phone: 'old', identifier: { phone: 'new' } })).toEqual({ identifier: { phone: 'new' } });
  });
  it('visibility hints are advisory: authorizeOperation still denies what the hint would hide and consent can deny', () => {
    const ctx = deriveTrustedContext({ actorId: 'a', orgRef: 'o', persona: 'CASHIER', sessionId: 's' }, 0);
    expect(visibleOperationsHint('CASHIER')).not.toContain('releaseDocument'); expect(() => authorizeOperation(ctx, 'releaseDocument', 'sub')).toThrow(/not permitted/);
    const clin = deriveTrustedContext({ actorId: 'a', orgRef: 'o', persona: 'CLINICIAN', sessionId: 's' }, 0);
    expect(() => authorizeOperation(clin, 'releaseDocument', 'sub', { personaAllowed: () => true, consent: () => 'REVOKED' })).toThrow(PassportSdkError);
    expect(() => rejectClientAuthority({ nested: { persona: 'ADMIN' } })).toThrow(PassportSdkError);
    expect(() => deriveTrustedContext(null, 0)).toThrow(PassportSdkError);
  });
  it('guide strings: four languages, no gaps, Arabic is RTL text', () => {
    expect(missingKeys(BASE_GUIDE)).toEqual([]); expect(t('ar', 'scan.prompt')).toMatch(/[؀-ۿ]/); expect(t('xx', 'scan.prompt')).toBe(t('en', 'scan.prompt'));
  });
});
