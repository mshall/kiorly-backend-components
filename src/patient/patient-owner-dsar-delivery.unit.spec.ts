/**
 * Q-749 red-first spec: wire owner-internal `deliverOwnerDsarExport` to its authorised rights-workflow caller.
 * Owner `PatientService.deliverOwnerDsarExportForSession` + additive owner HTTP caller `PatientController.deliverExport` (`POST /me/export/deliver`).
 * Synthetic rows only, no DB/network, no cross-service port payload op, legal completeness PENDING_PROFESSIONAL_VALIDATION.
 */
import { RequestMethod } from '@nestjs/common';
import { HTTP_CODE_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { PatientService } from './patient.service';
import { PatientController } from './patient.controller';
import { DSAR_LEGAL_COMPLETENESS_STATUS, requestOwnerDsarExport, type OwnerDsarDeps } from './owner-privacy-ops';
import { growthKey } from '../common/privacy-hash';
import { StrictOpsValidationPipe } from '../common/strict-dto';
import { AllExceptionsFilter } from '../common/errors';
import { AuthSessionService } from '../auth/auth-public';
import { Test } from '@nestjs/testing';
import { PORT_DEFS } from '../common/ports/port-definitions';

type Row = Record<string, any>;

const SUB = 'sub-q749-owner-synth-1';
const OTHER_SUB = 'sub-q749-other-synth-2';
const SID = 'sid-q749-session-owner-1';
const OTHER_SID = 'sid-q749-session-other-2';
const NID = '29912314567890'; // synthetic national id canary — must never appear in any delivery or error
const NID2 = '28898765432101';
const KEY = growthKey('dsar-delivery');
const NOW = Date.UTC(2027, 6, 1, 12, 0, 0);

function rawExportFor(sub: string): Row {
  return {
    profile: { nameEn: sub === SUB ? 'Sami Alpha Beta' : 'Other Person Gamma', market: 'EG', nationalId: NID, nationalIdEnc: NID, nationalIdHash: 'h', nationalIdLast4: '7890' },
    dependants: [{ id: 'dep-q749', nameEn: 'Lina', nationalIdEnc: NID2 }],
    extra: { tokenHash: 'th', secretHash: 'sh', ipHash: 'iph' },
  };
}

function makeFakePrisma() {
  const sessions = new Map<string, Row>([
    [SID, { sub: SUB, revokedAt: null }],
    [OTHER_SID, { sub: OTHER_SUB, revokedAt: null }],
  ]);
  const rows = new Map<string, Row>();
  const audits: Row[] = [];
  const calls: string[] = [];
  const state = { failDeliverAudit: false };
  const prisma = {
    authSession: {
      findUnique: async ({ where }: Row) => { calls.push('findSession'); return sessions.get(where.sid) ?? null; },
    },
    dataRequest: {
      upsert: async (args: Row) => {
        calls.push('upsert');
        const prev = rows.get(args.where.id);
        if (prev) return prev;
        const r = { id: args.create.id, sub: args.create.sub, kind: args.create.kind, status: args.create.status, result: args.create.result, requestedAt: args.create.requestedAt };
        rows.set(r.id, r);
        return r;
      },
      findUnique: async ({ where }: Row) => { calls.push('findExport'); return rows.get(where.id) ?? null; },
    },
    auditLog: {
      create: async ({ data }: Row) => {
        calls.push('audit');
        if (state.failDeliverAudit && data.action === 'dsar.export_delivered') throw new Error('audit db down ' + NID);
        audits.push(data);
        return data;
      },
    },
  };
  return { prisma, rows, audits, calls, state, sessions };
}

function makeDeps(fake: ReturnType<typeof makeFakePrisma>): OwnerDsarDeps {
  return {
    findSession: (sid) => fake.prisma.authSession.findUnique({ where: { sid } }),
    upsertExport: async ({ id, sub, result, now }) => {
      const r = await fake.prisma.dataRequest.upsert({ where: { id }, update: {}, create: { id, sub, kind: 'EXPORT', status: 'COMPLETED', result, requestedAt: now } });
      return r as any;
    },
    findExport: (id) => fake.prisma.dataRequest.findUnique({ where: { id } }) as any,
    audit: async (ev) => { await fake.prisma.auditLog.create({ data: { actor: ev.actorSub, action: ev.action, resource: 'DataRequest', resourceId: ev.resourceId ?? null, metadata: { code: ev.code } } }); },
    buildExport: async (sub) => rawExportFor(sub),
  };
}

function makeService(fake: ReturnType<typeof makeFakePrisma>): any {
  const svc: any = Object.assign(Object.create(PatientService.prototype), { prisma: fake.prisma });
  svc.buildExport = async (sub: string) => rawExportFor(sub);
  return svc;
}

async function generateTicket(fake: ReturnType<typeof makeFakePrisma>, sub = SUB, sid = SID, callId = 'call-q749-1') {
  return requestOwnerDsarExport(makeDeps(fake), { sub, sessionSid: sid, callId }, { nowMs: NOW, ticketKey: KEY });
}

describe('Q-749 owner-internal DSAR delivery binding on PatientService and PatientController (FIXTURE_TESTED)', () => {
  it('delivers sanitized scrubbed export on valid session + ticket before expiry with required audit and PENDING_PROFESSIONAL_VALIDATION label', async () => {
    const fake = makeFakePrisma();
    const g = await generateTicket(fake);
    const svc = makeService(fake);
    const out = await (svc as any).deliverOwnerDsarExportForSession(SUB, SID, { requestId: g.requestId, deliveryRef: g.deliveryRef }, NOW + 1000);
    expect(out.profile.nameEn).toBe('Sami Alpha Beta');
    expect(out.legalCompletenessStatus).toBe(DSAR_LEGAL_COMPLETENESS_STATUS);
    expect(out.legalCompletenessStatus).toBe('PENDING_PROFESSIONAL_VALIDATION');
    const blob = JSON.stringify(out);
    for (const bad of [NID, NID2, 'nationalId', 'nationalIdEnc', 'tokenHash', 'secretHash', 'ipHash']) expect(blob).not.toContain(bad);
    expect(fake.audits.some((a) => a.action === 'dsar.export_delivered' && a.actor === SUB && a.resourceId === g.requestId)).toBe(true);
  });

  it('uniformly refuses 403 DSAR_DELIVERY_REFUSED with refusal audit on cross-sub ticket, forged body sub/sessionSid, missing sid, tampered and expired ticket', async () => {
    const fake = makeFakePrisma();
    const g = await generateTicket(fake);
    const svc = makeService(fake);
    const cases: Array<{ sub: string; sid: string | undefined; body: Row; now: number }> = [
      { sub: OTHER_SUB, sid: OTHER_SID, body: { requestId: g.requestId, deliveryRef: g.deliveryRef }, now: NOW + 1 },
      { sub: SUB, sid: SID, body: { requestId: g.requestId, deliveryRef: g.deliveryRef, sub: OTHER_SUB, sessionSid: OTHER_SID }, now: NOW + 1 },
      { sub: SUB, sid: undefined, body: { requestId: g.requestId, deliveryRef: g.deliveryRef }, now: NOW + 1 },
      { sub: SUB, sid: '', body: { requestId: g.requestId, deliveryRef: g.deliveryRef }, now: NOW + 1 },
      { sub: SUB, sid: SID, body: { requestId: g.requestId, deliveryRef: g.deliveryRef.slice(0, -2) + 'zz' }, now: NOW + 1 },
      { sub: SUB, sid: SID, body: { requestId: g.requestId, deliveryRef: g.deliveryRef }, now: Date.parse(g.expiresAt) + 1 },
      { sub: SUB, sid: SID, body: { requestId: g.requestId, deliveryRef: g.deliveryRef, extra: 1 }, now: NOW + 1 },
    ];
    for (const c of cases) {
      let err: any = null;
      const beforeRefusals = fake.audits.filter((a) => a.action === 'dsar.export_delivery_refused').length;
      try { await (svc as any).deliverOwnerDsarExportForSession(c.sub, c.sid, c.body, c.now); } catch (e) { err = e; }
      expect(err).not.toBeNull();
      expect(err.status).toBe(403);
      expect(err.code).toBe('DSAR_DELIVERY_REFUSED');
      expect(String(err.message)).not.toContain(NID);
      expect(JSON.stringify(err.getResponse ? err.getResponse() : {})).not.toContain(NID);
      expect(fake.audits.filter((a) => a.action === 'dsar.export_delivery_refused').length).toBe(beforeRefusals + 1);
    }
  });

  it('fails closed 503 DSAR_AUDIT_UNAVAILABLE without returning export payload when required delivery audit fails', async () => {
    const fake = makeFakePrisma();
    const g = await generateTicket(fake);
    fake.state.failDeliverAudit = true;
    const svc = makeService(fake);
    let err: any = null;
    try { await (svc as any).deliverOwnerDsarExportForSession(SUB, SID, { requestId: g.requestId, deliveryRef: g.deliveryRef }, NOW + 1); } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(err.status).toBe(503);
    expect(err.code).toBe('DSAR_AUDIT_UNAVAILABLE');
    expect(String(err.message)).not.toContain(NID);
  });

  it('PatientController.deliverExport route POST export/deliver passes ONLY CurrentUser sub/sid and requestId/deliveryRef, ignoring forged body sub/sessionSid', async () => {
    const fake = makeFakePrisma();
    const g = await generateTicket(fake);
    const svc = makeService(fake);
    const ctrl: any = new PatientController(svc, { list: async () => [] } as never);
    expect(typeof ctrl.deliverExport).toBe('function');
    const u = { sub: SUB, sid: SID, roles: [] };
    const out = await ctrl.deliverExport(u as never, { requestId: g.requestId, deliveryRef: g.deliveryRef } as never);
    expect(out.profile.nameEn).toBe('Sami Alpha Beta');
    expect(JSON.stringify(out)).not.toContain(NID);

    const fn = (PatientController.prototype as any).deliverExport;
    expect(Reflect.getMetadata(PATH_METADATA, fn)).toBe('export/deliver');
    expect(Reflect.getMetadata(METHOD_METADATA, fn)).toBe(RequestMethod.POST);
    expect(Reflect.getMetadata(HTTP_CODE_METADATA, fn)).toBe(200);

    const other = { sub: OTHER_SUB, sid: OTHER_SID, roles: [] };
    let err: any = null;
    try {
      await ctrl.deliverExport(other as never, { requestId: g.requestId, deliveryRef: g.deliveryRef } as never);
    } catch (e) { err = e; }
    expect(err).not.toBeNull();
    expect(err.code).toBe('DSAR_DELIVERY_REFUSED');
  });

  it('delivers NO full export through any cross-service port op and adds NO new patient-identity port op for delivery', () => {
    const ops = Object.keys((PORT_DEFS['patient-identity'] as Row).ops);
    expect(ops).toContain('dsarExportGenerateOwner');
    expect(ops).toContain('dsarExportStatusOwner');
    for (const k of ops) expect(k.toLowerCase()).not.toContain('deliver');
    expect(typeof (PatientService.prototype as any).deliverOwnerDsarExportForSession).toBe('function');
    expect(typeof (PatientController.prototype as any).deliverExport).toBe('function');
    // Q-718 adds three additive read ops (dependantAuthority, dependantLabels, dependantBookingIdentity): 35 -> 38, then the F2/F3/F4 follow-up adds four (delegationDecision, relationshipReviewerProjection, offboardingRevokeAccess, offboardingReconciliation): 38 -> 42.
    expect(ops.length).toBe(42);
  });
});

describe('Q-749 IR B1 regression — global StrictOpsValidationPipe class instance through real HTTP and controller cache header', () => {
  it('controller handles an ExportDeliverBody class instance (prototype not Object.prototype) by handing service a plain object', async () => {
    const fake = makeFakePrisma();
    const g = await generateTicket(fake);
    const svc = makeService(fake);
    // build a real DTO class instance shape: simulate pipe transform output with non-Object.prototype prototype
    const classDto = Object.create({ __dtoMarker: true });
    classDto.requestId = g.requestId;
    classDto.deliveryRef = g.deliveryRef;
    const ctrl: any = new PatientController(svc, { list: async () => [] } as never);
    const out = await ctrl.deliverExport({ sub: SUB, sid: SID, roles: [] } as never, classDto as never);
    expect(out.profile.nameEn).toBe('Sami Alpha Beta');
  });

  it('real Nest HTTP POST /api/v1/me/export/deliver through StrictOpsValidationPipe returns 200 + Cache-Control no-store on valid ticket, 403 on bad ticket, pipe 400 on non-string field with zero delivery audit', async () => {
    const fake = makeFakePrisma();
    const g = await generateTicket(fake);
    const svc = makeService(fake);
    (svc as any).onModuleInit = () => {};
    const mod = await Test.createTestingModule({
      controllers: [PatientController],
      providers: [{ provide: PatientService, useValue: svc }, { provide: AuthSessionService, useValue: { list: async () => [] } }],
    }).compile();
    const app = mod.createNestApplication({ logger: false });
    app.setGlobalPrefix('api/v1');
    app.useGlobalPipes(new StrictOpsValidationPipe());
    app.useGlobalFilters(new AllExceptionsFilter());
    app.use((req: { user?: unknown }, _res: unknown, next: () => void) => { req.user = { sub: SUB, sid: SID, roles: [] }; next(); });
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address() as { port: number };
    const url = `http://127.0.0.1:${addr.port}/api/v1/me/export/deliver`;
    const post = (body: unknown) => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
    try {
      const okRes = await post({ requestId: g.requestId, deliveryRef: g.deliveryRef });
      const okBody = await okRes.json();
      expect(okRes.status).toBe(200);
      expect(okBody.profile?.nameEn).toBe('Sami Alpha Beta');
      expect(okBody.legalCompletenessStatus).toBe('PENDING_PROFESSIONAL_VALIDATION');
      expect(JSON.stringify(okBody)).not.toContain(NID);
      expect(String(okRes.headers.get('cache-control') ?? '')).toContain('no-store');

      const refuseBefore = fake.audits.filter((a) => a.action === 'dsar.export_delivery_refused').length;
      const badRes = await post({ requestId: g.requestId, deliveryRef: g.deliveryRef.slice(0, -2) + 'zz' });
      const badBody = await badRes.json();
      expect(badRes.status).toBe(403);
      expect(badBody.code).toBe('DSAR_DELIVERY_REFUSED');
      expect(JSON.stringify(badBody)).not.toContain(NID);
      expect(fake.audits.filter((a) => a.action === 'dsar.export_delivery_refused').length).toBe(refuseBefore + 1);

      // Under global pipe (whitelist: true, forbidNonWhitelisted: false default): extra body keys are STRIPPED by pipe -> valid delivery succeeds
      const extraRes = await post({ requestId: g.requestId, deliveryRef: g.deliveryRef, extra: 1 });
      expect(extraRes.status).toBe(200);
      await extraRes.json();

      // Missing / non-string field: rejected 400 by the validation pipe BEFORE controller, with ZERO new delivery-refusal audit rows
      const p400Before = fake.audits.filter((a) => a.action === 'dsar.export_delivery_refused').length;
      const nonStrRes = await post({ requestId: 123, deliveryRef: g.deliveryRef });
      const nonStrBody = await nonStrRes.json();
      expect(nonStrRes.status).toBe(400);
      expect(nonStrBody.code ?? 'BAD_REQUEST').not.toBe('DSAR_DELIVERY_REFUSED');
      expect(JSON.stringify(nonStrBody)).not.toContain(NID);
      expect(fake.audits.filter((a) => a.action === 'dsar.export_delivery_refused').length).toBe(p400Before);
    } finally {
      await app.close();
    }
  });
});

