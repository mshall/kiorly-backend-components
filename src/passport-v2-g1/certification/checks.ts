import type { Handler } from '../sdk/adapter';
import { GUIDE_KEYS, missingKeys } from '../sdk/guides';
import { INTEGRATION_CAPABILITIES, supports, type IntegrationCapability } from '../sdk/adapter';
import { labelledControl, statusRegion, dirFor, targetSize, qrScanFallback } from '../sdk/a11y';
import { PassportSdkError, type SdkErrorCode } from '../sdk/errors';
import { OPERATIONS, OPERATION_IDS, type OperationId } from '../sdk/operations';
import type { Harness } from '../sdk/sandbox/harness';
import { SANDBOX_WEBHOOK_SECRET } from '../sdk/sandbox/harness';
import { receiveWebhook, signWebhook, verifyWebhook } from '../sdk/webhooks';
import { CONTRACT_VERSION } from '../sdk/version';
import { SANDBOX_ORGS } from '../sdk/adopters/local-memory';

export type CheckStatus = 'PASS' | 'FAIL' | 'NOT_APPLICABLE';
export interface CheckResult { id: string; title: string; kind: 'sdk' | 'integration'; evidence: 'behavioral' | 'declared'; status: CheckStatus; detail?: string }
export interface Check { id: string; title: string; kind: 'sdk' | 'integration'; evidence: 'behavioral' | 'declared'; /** NOT_APPLICABLE when the product validly excludes every listed operation. */ needs?: OperationId[]; run(h: Harness): Promise<void> }

const fail = (m: string): never => { throw new Error(m); };
const expectCode = async (p: Promise<unknown>, code: SdkErrorCode, what: string): Promise<PassportSdkError> => {
  try { await p; } catch (e) { if (e instanceof PassportSdkError && e.code === code) return e; return fail(`${what}: expected ${code}, got ${e instanceof PassportSdkError ? e.code : String(e)}`); }
  return fail(`${what}: expected ${code}, call succeeded`);
};
const S = 'sub_sandbox_001';
const key = (n: string) => `cert-${n}-0123456789abcdef`;
const registerBody = (h: Harness, extra: Record<string, unknown> = {}) => ({ name: 'Synthetic Registrant', phone: '+201099990001', serviceContext: h.adapter.sandboxFixtures.registerContext, assurance: 'SUBSTANTIAL', ...h.adapter.sandboxFixtures.registerExtra, ...extra });

export const SDK_CHECKS: Check[] = [
  { id: 'S01-contract', title: 'Contract version negotiated; unsupported generation refused with a typed error', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const ok = await h.server.handle({ op: 'lookupPatient', contractVersion: CONTRACT_VERSION, session: { actorId: 'a', orgRef: SANDBOX_ORGS.A, persona: 'RECEPTION', sessionId: 's' }, body: { identifier: { phone: '+201000000001' } } });
    if (!Array.isArray(ok.items)) fail('current contract did not answer');
    await expectCode(h.server.handle({ op: 'lookupPatient', contractVersion: 'kiorly.passport-sdk/99', session: { actorId: 'a', orgRef: SANDBOX_ORGS.A, persona: 'RECEPTION', sessionId: 's' }, body: { identifier: {} } }), 'UNSUPPORTED_CONTRACT_VERSION', 'future contract');
  } },
  { id: 'S02-declarations', title: 'Every operation is supported or validly excluded; handlers match declarations', kind: 'sdk', evidence: 'behavioral', async run(h) {
    for (const op of OPERATION_IDS) {
      const c = h.adapter.capabilities[op]; if (!c) fail(`no declaration for ${op}`);
      if (c.supported) { if (!h.adapter.handlers[op]) fail(`${op} declared supported without a handler`); }
      else {
        if (!OPERATIONS[op].conditional) fail(`${op} is required for every product and cannot be excluded`);
        for (const f of ['reason', 'evidence', 'reviewedBy', 'reviewedAt'] as const) if (!String(c[f] ?? '').trim()) fail(`${op} exclusion lacks ${f}`);
        if (h.adapter.handlers[op]) fail(`${op} is excluded but still has a handler`);
      }
    }
    const docs = ['requestDocument', 'releaseDocument'] as const;
    if (supports(h.adapter, docs[0]) !== supports(h.adapter, docs[1])) fail('document request and release must be offered together or excluded together');
  } },
  { id: 'S03-unsupported', title: 'Excluded operations answer UNSUPPORTED_BY_PRODUCT (never a fake success, 404 or 500)', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const ex = OPERATION_IDS.filter((o) => !supports(h.adapter, o));
    for (const op of ex) { const e = await expectCode(h.clientAs('manager').call(op, {}), 'UNSUPPORTED_BY_PRODUCT', op); if (e.status !== 501) fail('wrong status'); }
  } },
  { id: 'S04-server-authority', title: 'Server derives actor, organisation, branch, persona; caller-stated authority is rejected; unauthenticated is refused', kind: 'sdk', evidence: 'behavioral', async run(h) {
    for (const k of ['orgRef', 'persona', 'branchId', 'actorId', 'role', 'visibleOperations']) await expectCode(h.clientAs('reception').call('lookupPatient', { identifier: { phone: '+201000000001' }, [k]: 'x' }), 'CLIENT_AUTHORITY_REJECTED', k);
    await expectCode(h.clientAs('reception').call('lookupPatient', { identifier: { name: 'x', orgRef: SANDBOX_ORGS.B } }), 'CLIENT_AUTHORITY_REJECTED', 'nested');
    await expectCode(new (await import('../sdk/client')).PassportSdkClient({ transport: h.transportAs(null) }).call('lookupPatient', { identifier: {} }), 'UNAUTHENTICATED', 'anonymous');
    await expectCode(h.clientAs('technician').call('invitePatient', { subjectRef: S, channel: 'SMS' }), 'FORBIDDEN', 'persona outside matrix');
  } },
  { id: 'S05-idempotency', title: 'Same key returns the original result with no second effect; changed body conflicts; key required', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const c = h.clientAs('reception'); const before = h.events.length; const k = key('reg');
    const a = await c.call('registerPatient', registerBody(h), { idempotencyKey: k }); const b = await c.call('registerPatient', registerBody(h), { idempotencyKey: k });
    if (JSON.stringify(a) !== JSON.stringify(b)) fail('replay returned a different response');
    if (h.events.length - before !== 1) fail(`replay produced ${h.events.length - before} events, expected 1`);
    await expectCode(c.call('registerPatient', registerBody(h, { name: 'Changed Name' }), { idempotencyKey: k }), 'IDEMPOTENCY_CONFLICT', 'changed body');
    await expectCode(h.server.handle({ op: 'registerPatient', contractVersion: CONTRACT_VERSION, session: { actorId: 'a', orgRef: SANDBOX_ORGS.A, persona: 'RECEPTION', sessionId: 's' }, body: registerBody(h) }), 'IDEMPOTENCY_KEY_REQUIRED', 'missing key');
    const k2 = key('reg-org'); await h.clientAs('otherOrgReception').call('registerPatient', registerBody(h, { phone: '+201099990002' }), { idempotencyKey: k2 });
    const again = await c.call('registerPatient', registerBody(h, { phone: '+201099990003' }), { idempotencyKey: k2 }).catch((e) => e);
    if (again instanceof PassportSdkError) fail(`the same key in another organisation must be independent (${again.code})`);
  } },
  { id: 'S06-retry', title: 'Transient failure is retried with the same key and produces one record', kind: 'sdk', evidence: 'behavioral', async run(h) {
    let n = 0; const c = h.clientAs('reception', { fail: () => ++n === 1 });
    const before = h.events.length; const r = await c.call('registerPatient', registerBody(h, { phone: '+201099990004' }));
    if (!r.id) fail('no result after retry'); if (h.events.length - before !== 1) fail('retry duplicated the effect');
    const slow = new (await import('../sdk/client')).PassportSdkClient({ transport: async () => ({ status: 429, headers: { 'retry-after': '2' }, body: new PassportSdkError('RATE_LIMITED').toBody() }), sleep: async () => undefined, maxAttempts: 3 });
    await expectCode(slow.call('lookupPatient', { identifier: {} }), 'RATE_LIMITED', 'bounded retries');
  } },
  { id: 'S07-pagination', title: 'Cursor pagination is bounded, ordered and complete', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const c = h.clientAs('reception'); const seen: string[] = [];
    for await (const i of c.lookupAll({ identifier: { name: 'Sample' }, limit: 1 })) seen.push(String(i.id));
    if (seen.length < 2 || new Set(seen).size !== seen.length) fail(`pages not complete or duplicated: ${seen.join(',')}`);
    await expectCode(c.call('lookupPatient', { identifier: { name: 'Sample' }, limit: 500 }), 'VALIDATION_FAILED', 'page size cap');
    await expectCode(c.call('lookupPatient', { identifier: { name: 'Sample' }, cursor: '!!bad' }), 'VALIDATION_FAILED', 'bad cursor');
  } },
  { id: 'S08-tenant', title: 'Another organisation cannot see or act on this one; a miss and a foreign record look identical', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const o = h.clientAs('otherOrgReception');
    const r = await o.call('lookupPatient', { identifier: { phone: '+201000000001' } }); if ((r.items as unknown[]).length) fail('foreign record visible in lookup');
    const foreign = await expectCode(o.call('launchPortal', { subjectRef: S, target: 'PORTAL' }), 'NOT_FOUND', 'foreign subject');
    const missing = await expectCode(o.call('launchPortal', { subjectRef: 'sub_does_not_exist', target: 'PORTAL' }), 'NOT_FOUND', 'missing subject');
    if (JSON.stringify({ ...foreign.toBody().error, requestId: 0 }) !== JSON.stringify({ ...missing.toBody().error, requestId: 0 })) fail('foreign and missing differ (enumeration)');
  } },
  { id: 'S09-consent-and-role', title: 'Release needs authority and consent evaluated at release time; revoked consent stops it; technician and cashier cannot release', kind: 'sdk', evidence: 'behavioral', needs: ['releaseDocument', 'requestConsent'], async run(h) {
    const fx = h.adapter.sandboxFixtures; const body = { subjectRef: fx.documentSubject!, documentId: fx.documentId!, recipient: 'CONSENTED_PROVIDER', recipientRef: 'prov_x' };
    await expectCode(h.clientAs('technician').call('releaseDocument', { ...body, recipient: 'PATIENT' }), 'FORBIDDEN', 'technician');
    await expectCode(h.clientAs('cashier').call('releaseDocument', { ...body, recipient: 'PATIENT' }), 'FORBIDDEN', 'cashier');
    await expectCode(h.clientAs('clinician').call('releaseDocument', body), 'CONSENT_REQUIRED', 'no grant');
    const rq = await h.clientAs('clinician').call('requestConsent', { subjectRef: fx.documentSubject!, purpose: 'DOCUMENT_SHARING', scopes: ['DOCUMENTS', 'RESULTS'] });
    if (rq.status !== 'PENDING') fail('consent must start PENDING');
    await expectCode(h.clientAs('clinician').call('releaseDocument', body), 'CONSENT_REQUIRED', 'pending is not consent');
    h.pp.patientDecides(String(rq.id), true);
    const ok = await h.clientAs('clinician').call('releaseDocument', body); if (ok.status !== 'RELEASED') fail('release after consent failed');
    h.pp.revokeAll(fx.documentSubject!);
    await expectCode(h.clientAs('clinician').call('releaseDocument', body), 'CONSENT_REVOKED', 'after revocation');
  } },
  { id: 'S10-audit', title: 'Every call is audited with the derived actor, organisation and persona; denials are audited; no request values are stored', kind: 'sdk', evidence: 'behavioral', async run(h) {
    await h.clientAs('reception').call('lookupPatient', { identifier: { phone: '+201000000001' } });
    await h.clientAs('technician').call('invitePatient', { subjectRef: S, channel: 'SMS' }).catch(() => undefined);
    const ok = h.audit.find((a) => a.op === 'lookupPatient'); const den = h.audit.find((a) => a.op === 'invitePatient' && a.outcome === 'DENIED');
    if (!ok || ok.actorId !== 'staff_reception_1' || ok.orgRef !== SANDBOX_ORGS.A || ok.persona !== 'RECEPTION' || !ok.requestId) fail('audit row incomplete');
    if (!den) fail('denial was not audited');
    if (JSON.stringify(h.audit).includes('+201000000001')) fail('audit contains a request value');
  } },
  { id: 'S11-webhooks', title: 'Signed webhooks verify; tampering, staleness, replay and unknown schema are refused; rotation works', kind: 'sdk', evidence: 'behavioral', async run(h) {
    await h.clientAs('reception').call('registerPatient', registerBody(h, { phone: '+201099990005' }));
    const d = h.deliveries.at(-1); if (!d) fail('no webhook produced');
    const seen = new Set<string>(); const now = h.clock.now;
    const env = receiveWebhook({ secrets: [SANDBOX_WEBHOOK_SECRET], header: d!.header, rawBody: d!.rawBody, nowMs: now, seen }); if (!env.id) fail('not parsed');
    await expectCode(Promise.resolve().then(() => receiveWebhook({ secrets: [SANDBOX_WEBHOOK_SECRET], header: d!.header, rawBody: d!.rawBody, nowMs: now, seen })), 'WEBHOOK_REPLAYED', 'duplicate id');
    await expectCode(Promise.resolve().then(() => verifyWebhook({ secrets: [SANDBOX_WEBHOOK_SECRET], header: d!.header, rawBody: d!.rawBody + ' ', nowMs: now })), 'WEBHOOK_SIGNATURE_INVALID', 'tampered');
    await expectCode(Promise.resolve().then(() => verifyWebhook({ secrets: [SANDBOX_WEBHOOK_SECRET], header: d!.header, rawBody: d!.rawBody, nowMs: now + 3_600_000 })), 'WEBHOOK_REPLAYED', 'stale');
    await expectCode(Promise.resolve().then(() => verifyWebhook({ secrets: ['other-secret'], header: d!.header, rawBody: d!.rawBody, nowMs: now })), 'WEBHOOK_SIGNATURE_INVALID', 'wrong secret');
    verifyWebhook({ secrets: ['new-secret', SANDBOX_WEBHOOK_SECRET], header: signWebhook(SANDBOX_WEBHOOK_SECRET, d!.rawBody, now), rawBody: d!.rawBody, nowMs: now });
    const bad = JSON.stringify({ ...env, schemaVersion: '9' });
    await expectCode(Promise.resolve().then(() => receiveWebhook({ secrets: [SANDBOX_WEBHOOK_SECRET], header: signWebhook(SANDBOX_WEBHOOK_SECRET, bad, now), rawBody: bad, nowMs: now, seen: new Set() })), 'VALIDATION_FAILED', 'unknown schema version');
    if (/\+2010|Synthetic Registrant/.test(d!.rawBody)) fail('webhook payload carries a phone or name');
  } },
  { id: 'S12-qr', title: 'QR failures are one neutral answer (unknown, expired, foreign tenant, wrong kind); scanning does not redeem', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const code = h.pp.issueQr(SANDBOX_ORGS.A, 'CHECK_IN'); const c = h.clientAs('reception');
    const r = await c.call('scanQr', { code, expectedKind: 'CHECK_IN' }); if (r.redeemable !== true) fail('valid scan not redeemable');
    const again = await c.call('scanQr', { code }); if (again.challengeId !== r.challengeId) fail('scanning consumed the code');
    const errs: string[] = [];
    for (const [who, cd, kind] of [['reception', 'qrc_unknown', undefined], ['otherOrgReception', code, undefined], ['reception', code, 'INVOICE']] as const) {
      const e = await expectCode(h.clientAs(who).call('scanQr', { code: cd, ...(kind ? { expectedKind: kind } : {}) }), 'QR_INVALID', `${who}/${cd}/${kind}`); errs.push(e.message);
    }
    const old = h.pp.issueQr(SANDBOX_ORGS.A, 'CHECK_IN', 1); h.clock.now += 5_000;
    errs.push((await expectCode(c.call('scanQr', { code: old }), 'QR_INVALID', 'expired')).message);
    if (new Set(errs).size !== 1) fail('QR failure messages differ (oracle)');
  } },
  { id: 'S13-no-double-effect', title: 'Arrival and payment requests are safe to repeat with a new key (no duplicate collection)', kind: 'sdk', evidence: 'behavioral', needs: ['requestPayment'], async run(h) {
    const fx = h.adapter.sandboxFixtures; const c = h.clientAs('cashier');
    const a = await c.call('requestPayment', { subjectRef: S, invoiceRef: fx.invoiceRef, amountMinor: 5000, currency: 'EGP' }, { idempotencyKey: key('p1') });
    const b = await c.call('requestPayment', { subjectRef: S, invoiceRef: fx.invoiceRef, amountMinor: 5000, currency: 'EGP' }, { idempotencyKey: key('p2') });
    if (a.status !== 'REQUESTED' || b.status !== 'ALREADY_REQUESTED' || a.id !== b.id) fail('second request created a second payment');
  } },
  { id: 'S14-arrival', title: 'Arrival is idempotent per reference and branch', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const fx = h.adapter.sandboxFixtures; const c = h.clientAs('reception');
    const a = await c.call('recordArrival', { subjectRef: S, reference: fx.arrivalReference, method: 'MANUAL' }, { idempotencyKey: key('a1') });
    const b = await c.call('recordArrival', { subjectRef: S, reference: fx.arrivalReference, method: 'QR' }, { idempotencyKey: key('a2') });
    if (a.status !== 'ARRIVED' || b.status !== 'ALREADY_ARRIVED') fail('arrival not idempotent');
    await expectCode(c.call('recordArrival', { subjectRef: S, reference: 'UNKNOWN-REF', method: 'MANUAL' }), 'NOT_FOUND', 'unknown reference');
  } },
  { id: 'S15-family-context', title: 'Family context reports a changed epoch after authority changes', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const c = h.clientAs('reception'); const a = await c.call('getFamilyContext', { subjectRef: S }); h.pp.revokeAll(S); const b = await c.call('getFamilyContext', { subjectRef: S });
    if (Number(b.contextEpoch) <= Number(a.contextEpoch)) fail('epoch did not advance');
  } },
  { id: 'S16-identity-conflict', title: 'A clashing local record raises a conflict, never an automatic merge; a manager resolves it', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const c = h.clientAs('reception'); h.pp.ensureSubject('sub_dup'); h.pp.ensureSubject('sub_dup2');
    await c.call('linkPatient', { subjectRef: 'sub_dup', localRecordNo: 'DUP-1', assurance: 'SUBSTANTIAL' }, { idempotencyKey: key('l1') });
    await expectCode(c.call('linkPatient', { subjectRef: 'sub_dup2', localRecordNo: 'DUP-1', assurance: 'SUBSTANTIAL' }, { idempotencyKey: key('l2') }), 'IDENTITY_CONFLICT', 'same local number, other person');
    await expectCode(c.call('linkPatient', { subjectRef: 'sub_dup', localRecordNo: 'DUP-1', assurance: 'SUBSTANTIAL' }, { idempotencyKey: key('l3') }), 'ALREADY_LINKED', 'second link');
    const cid = [...h.pp.conflicts.values()][0]?.id; if (!cid) fail('no conflict opened');
    await expectCode(h.clientAs('reception').call('resolveIdentityConflict', { conflictId: cid, decision: 'KEEP_SEPARATE' }, { idempotencyKey: key('r0') }), 'FORBIDDEN', 'reception cannot resolve');
    const r = await h.clientAs('manager').call('resolveIdentityConflict', { conflictId: cid, decision: 'KEEP_SEPARATE' }, { idempotencyKey: key('r1') });
    if (r.status !== 'RESOLVED') fail('not resolved');
  } },
  { id: 'S17-registration-context', title: 'Registration honours the product\'s minimum fields and refuses silent duplicates', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const c = h.clientAs('reception'); const fx = h.adapter.sandboxFixtures;
    if (fx.registerExtra) await expectCode(c.call('registerPatient', { name: 'No Id', serviceContext: fx.registerContext, phone: '+201099990006' }), 'VALIDATION_FAILED', 'product-required identifier');
    await expectCode(c.call('registerPatient', registerBody(h, { phone: '+201000000001' }), { idempotencyKey: key('dup') }), 'IDENTITY_CONFLICT', 'duplicate phone');
    await expectCode(c.call('registerPatient', { ...registerBody(h), unknownField: 1 }), 'VALIDATION_FAILED', 'unknown field');
  } },
  { id: 'S18-previous-consumers', title: 'A 1.0 consumer using deprecated field names still works', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const r = await h.clientAs('reception').call('lookupPatient', { phone: '+201000000001' });
    if ((r.items as unknown[]).length !== 1) fail('deprecated lookup shape not honoured');
  } },
  { id: 'S19-a11y-i18n', title: 'Four-language guide strings complete; accessibility primitives enforce labels, live regions, RTL and target size', kind: 'sdk', evidence: 'behavioral', async run(h) {
    const miss = missingKeys(h.adapter.guides); if (miss.length) fail(`missing strings: ${miss.slice(0, 5).join(',')}`);
    if (GUIDE_KEYS.length < 10) fail('guide catalogue too small');
    if (dirFor('ar') !== 'rtl' || dirFor('fr') !== 'ltr') fail('direction');
    if (statusRegion('error', 'x').web['aria-live'] !== 'assertive' || statusRegion('pending', 'x').web['aria-live'] !== 'polite') fail('live regions');
    let threw = false; try { labelledControl(' '); } catch { threw = true; } if (!threw) fail('unlabelled control accepted');
    if (targetSize(40, 44).ok || !targetSize(44, 44).ok) fail('target size'); if (!qrScanFallback('ar').manualEntry) fail('no manual QR route');
  } },
];

/** Section 26 capability checks: the product's declaration plus, where the SDK can observe it, the behaviour. */
const E = (cap: IntegrationCapability): Check['evidence'] => (['serviceCatalog', 'marketplaceReadiness', 'guides'].includes(cap) ? 'declared' : 'behavioral');
const descriptorCheck = (cap: IntegrationCapability, title: string, behave?: (h: Harness) => Promise<void>): Check => ({
  id: `I-${cap}`, title, kind: 'integration', evidence: behave ? 'behavioral' : E(cap),
  async run(h) {
    const e = h.adapter.integration?.[cap]; if (!e) fail(`capability ${cap} is not declared`);
    if (e.status === 'IMPLEMENTED') { if (!e.evidence?.trim() || !e.owner?.trim()) fail('implemented capability needs evidence and owner'); }
    else fail(`${cap} is excluded; every integration capability is required (${e.reason})`);
    if (behave) await behave(h);
  },
});
export const INTEGRATION_CHECKS: Check[] = [
  descriptorCheck('globalIdentity', 'Uses Global Identity: subjects are Passport refs, not product ids', async (h) => { const r = await h.clientAs('reception').call('registerPatient', registerBody(h, { phone: '+201099990010' })); if (!String(r.subjectRef).startsWith('sub_')) fail('subject ref is not a Passport reference'); }),
  descriptorCheck('registration', 'Registration by context works end to end'),
  descriptorCheck('localLinking', 'Local record numbers live in a product namespace; two organisations may reuse a number without clashing', async (h) => {
    if (!h.adapter.localIdNamespace.includes('.')) fail('namespace must be product-scoped (product.entity)');
    h.pp.ensureSubject('sub_ns1'); h.pp.ensureSubject('sub_ns2');
    await h.clientAs('reception').call('linkPatient', { subjectRef: 'sub_ns1', localRecordNo: 'NS-1', assurance: 'SUBSTANTIAL' }); await h.clientAs('otherOrgReception').call('linkPatient', { subjectRef: 'sub_ns2', localRecordNo: 'NS-1', assurance: 'SUBSTANTIAL' });
  }),
  descriptorCheck('consent', 'Consent: a request starts pending and grants nothing', async (h) => { const r = await h.clientAs('clinician').call('requestConsent', { subjectRef: S, purpose: 'CARE', scopes: ['VISITS'] }); if (r.status !== 'PENDING') fail('consent request is not pending'); }),
  descriptorCheck('portal', 'Portal launch is short-lived and carries no medical or patient identifier in the URL', async (h) => { const r = await h.clientAs('reception').call('launchPortal', { subjectRef: S, target: 'PORTAL', locale: 'ar' }); if (String(r.url).includes(S) || String(r.url).includes('0001')) fail('portal URL leaks an identifier'); if (Date.parse(String(r.expiresAt)) - h.clock.now > 600_000) fail('launch lives too long'); }),
  descriptorCheck('messaging', 'Messaging goes only to the test sink and emits the canonical event', async (h) => { await h.clientAs('reception').call('invitePatient', { subjectRef: S, channel: 'SMS', locale: 'en' }); if (!h.pp.sink.some((s) => s.kind === 'invitation')) fail('invitation not queued to the sink'); if (!h.events.some((e) => e.type === 'patient.invited')) fail('patient.invited not emitted'); }),
  descriptorCheck('serviceCatalog', 'Service catalog mapping declared (declared evidence only; behavioural proof arrives with the V2 s09 catalog)'),
  descriptorCheck('marketplaceReadiness', 'Marketplace readiness declared; the product works with the Marketplace disabled (declared evidence only)'),
  descriptorCheck('audit', 'Audit rows carry actor, organisation and persona for every call', async (h) => { await h.clientAs('reception').call('lookupPatient', { identifier: { phone: '+201000000002' } }); const a = h.audit.at(-1); if (!a || !a.actorId || !a.orgRef || !a.persona) fail('audit incomplete'); }),
  descriptorCheck('tenantIsolation', 'Tenant isolation holds', async (h) => { const r = await h.clientAs('otherOrgReception').call('lookupPatient', { identifier: { phone: '+201000000001' } }); if ((r.items as unknown[]).length) fail('cross-tenant read'); }),
  descriptorCheck('languages', 'Arabic, English, French and Spanish strings complete', async (h) => { const m = missingKeys(h.adapter.guides); if (m.length) fail(`missing ${m[0]}`); }),
  descriptorCheck('guides', 'Role-based guides provided (declared evidence only)'),
  {
    id: 'I-endToEnd', title: 'End to end: lookup miss, register, link, consent, release (if offered), arrival, payment (if offered), portal; events and audit consistent', kind: 'integration', evidence: 'behavioral',
    async run(h) {
      const e = h.adapter.integration?.endToEnd; if (!e || e.status !== 'IMPLEMENTED') fail('endToEnd not implemented');
      const fx = h.adapter.sandboxFixtures; const c = h.clientAs('reception'); const lk = await c.call('lookupPatient', { identifier: { phone: '+201099990020' }, anonymousAllowed: false });
      if ((lk.items as unknown[]).length) fail('unexpected hit');
      const reg = await c.call('registerPatient', registerBody(h, { phone: '+201099990020', name: 'E2E Person' })); const sub = String(reg.subjectRef);
      await c.call('linkPatient', { subjectRef: sub, localRecordNo: String(reg.id), assurance: 'SUBSTANTIAL' });
      await c.call('invitePatient', { subjectRef: sub, channel: 'WHATSAPP', locale: 'ar' });
      const cr = await h.clientAs('clinician').call('requestConsent', { subjectRef: sub, purpose: 'CARE', scopes: ['VISITS', 'DOCUMENTS'] }); h.pp.patientDecides(String(cr.id), true);
      if (supports(h.adapter, 'requestDocument')) { const d = await h.clientAs('clinician').call('requestDocument', { subjectRef: sub, documentKind: 'SUMMARY' }); if (d.status !== 'REQUESTED') fail('document request not usable after consent'); }
      await c.call('recordArrival', { subjectRef: sub, reference: fx.arrivalReference, method: 'MANUAL' });
      if (supports(h.adapter, 'requestPayment')) await h.clientAs('cashier').call('requestPayment', { subjectRef: sub, invoiceRef: fx.invoiceRef, amountMinor: 1000, currency: 'EGP' });
      await c.call('launchPortal', { subjectRef: sub, target: 'PORTAL' });
      const types = new Set(h.events.map((x) => x.type));
      for (const t of ['patient.registered', 'patient.link.confirmed', 'patient.invited', 'consent.requested', 'arrival.recorded', 'portal.launched']) if (!types.has(t)) fail(`event ${t} missing`);
      if (h.audit.filter((a) => a.outcome === 'OK').length < 8) fail('audit rows missing');
    },
  },
];
export const ALL_CHECKS: Check[] = [...SDK_CHECKS, ...INTEGRATION_CHECKS];
export const INTEGRATION_IDS = INTEGRATION_CAPABILITIES.map((c) => `I-${c}`);
export type { Handler };
