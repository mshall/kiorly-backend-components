import 'reflect-metadata';
import type { CommsOwnerPort } from '../common/ports/comms-owner-port';
import '../comms/comms-templates.i18n'; // registers the in-code COMMS_TEMPLATE generic sources (`*.otp`, ...)
import { ContentI18nService } from './content-i18n.service';
import { LocalCommsOwnerPort } from '../comms-owner-port/local-comms-owner-port';
import { RemoteCommsOwnerPort } from '../comms-owner-port/remote-comms-owner-port';

/**
 * W1 comms owner-port slice (Q-440/1100Z item 3): `sourceOf('COMMS_TEMPLATE')` reads the ACTIVE hub template through the
 * comms owner port (LOCAL/REMOTE) instead of a local Prisma delegate on the comms-owned table. A missing port or no ACTIVE
 * row falls back to the in-code generic source only; it never falls back to a local table read.
 */
describe('content-i18n COMMS_TEMPLATE source through the comms owner port', () => {
  const row = { key: 'kiorly.otp', version: 3, subjectEn: 'DB subject', subjectAr: 'موضوع', textEn: 'DB body {code}', textAr: 'نص {code}' };
  const portOf = (activeTemplate: jest.Mock): CommsOwnerPort => ({ mode: 'LOCAL', activeTemplate } as unknown as CommsOwnerPort);
  const svc = (port?: CommsOwnerPort) => new ContentI18nService({} as never, {} as never, {} as never, port);

  it('reads the ACTIVE template through the port and never through a local Prisma delegate', async () => {
    const activeTemplate = jest.fn(async () => ({ template: row, asOf: '2026-12-29T00:00:00.000Z' }));
    const item = await svc(portOf(activeTemplate)).sourceOf('COMMS_TEMPLATE', 'kiorly.otp', 'text');
    expect(activeTemplate).toHaveBeenCalledTimes(1);
    expect(activeTemplate).toHaveBeenCalledWith({ key: 'kiorly.otp' });
    expect(item).toMatchObject({ entity: 'COMMS_TEMPLATE', entityKey: 'kiorly.otp', en: 'DB body {code}', ar: 'نص {code}' });
  });

  it('uses the owner answer for subject text too', async () => {
    const activeTemplate = jest.fn(async () => ({ template: row, asOf: '2026-12-29T00:00:00.000Z' }));
    const item = await svc(portOf(activeTemplate)).sourceOf('COMMS_TEMPLATE', 'kiorly.otp', 'subject');
    expect(item).toMatchObject({ entityKey: 'kiorly.otp', en: 'DB subject', ar: 'موضوع' });
  });

  it('no ACTIVE row -> the in-code generic source (not an error, not a local read)', async () => {
    const activeTemplate = jest.fn(async () => ({ template: null, asOf: '2026-12-29T00:00:00.000Z' }));
    const item = await svc(portOf(activeTemplate)).sourceOf('COMMS_TEMPLATE', 'kiorly.otp', 'text');
    expect(activeTemplate).toHaveBeenCalledTimes(1);
    expect(item).toMatchObject({ entity: 'COMMS_TEMPLATE', entityKey: 'kiorly.otp' });
    expect(item?.en).toBeTruthy();
    expect(item?.en).not.toBe('DB body {code}');
  });

  it('no port wired -> the in-code generic source; the table is not read locally', async () => {
    const item = await svc().sourceOf('COMMS_TEMPLATE', 'kiorly.otp', 'text');
    expect(item).toMatchObject({ entity: 'COMMS_TEMPLATE', entityKey: 'kiorly.otp' });
    expect(item?.en).toBeTruthy();
    expect(item?.en).not.toBe('DB body {code}');
  });
  // ---- IR CHANGES_REQUESTED 1300Z: generic `*.otp` keys (the entityKey of every in-code generic COMMS_TEMPLATE source) must not be refused ----
  const localPort = (templateSource: (key: string) => Promise<unknown>) => new LocalCommsOwnerPort({} as never, { templateSource } as never);
  const remotePort = (template: unknown = null) => new RemoteCommsOwnerPort({ call: async () => ({ template, asOf: '2026-12-29T00:00:00.000Z' }) } as never);
  const hubGeneric = { key: '*.otp', version: 4, subjectEn: 'gen subject', subjectAr: 'عام', textEn: 'gen body {code}', textAr: 'نص {code}' };
  const EDITOR = { sub: 'u_editor', roles: ['ops_admin'] } as never;
  const svcWith = (port: CommsOwnerPort | undefined, prisma: never = {} as never) => new ContentI18nService(prisma, {} as never, {} as never, port);
  function draftPrisma() {
    const rows: Array<Record<string, unknown>> = [];
    const tx = {
      contentTranslation: {
        findFirst: async () => rows.at(-1) ?? null,
        updateMany: async () => ({ count: 0 }),
        create: async ({ data }: { data: Record<string, unknown> }) => { const r = { ...data, id: 'ct_1', createdAt: new Date(), updatedAt: new Date() }; rows.push(r); return r; },
      },
    };
    return { prisma: { $transaction: async (cb: (t: unknown) => unknown) => cb(tx), auditLog: { create: async () => ({}) } } as never, rows };
  }
  it('IR 1300Z: real LOCAL port accepts the generic key *.<name> in sourceOf (in-code source, and a hub row when present)', async () => {
    const none = await svcWith(localPort(async () => null)).sourceOf('COMMS_TEMPLATE', '*.otp', 'text');
    expect(none).toMatchObject({ entity: 'COMMS_TEMPLATE', entityKey: '*.otp' });
    expect(none?.en).toBeTruthy();
    const hub = await svcWith(localPort(async () => hubGeneric)).sourceOf('COMMS_TEMPLATE', '*.otp', 'text');
    expect(hub).toMatchObject({ entityKey: '*.otp', en: 'gen body {code}', ar: 'نص {code}' });
  });
  it('IR 1300Z: real LOCAL port accepts *.<name> in saveDraft (draft saved, no 400)', async () => {
    const { prisma, rows } = draftPrisma();
    const src = await svcWith(localPort(async () => null)).sourceOf('COMMS_TEMPLATE', '*.otp', 'text');
    const out = await svcWith(localPort(async () => null), prisma).saveDraft(EDITOR, { entity: 'COMMS_TEMPLATE', entityKey: '*.otp', field: 'text', language: 'fr', text: src!.en });
    expect(out).toMatchObject({ entityKey: '*.otp', language: 'fr' });
    expect(rows).toHaveLength(1);
  });
  it('IR 1300Z: REMOTE client accepts *.<name> in sourceOf and saveDraft', async () => {
    const { prisma } = draftPrisma();
    const src = await svcWith(remotePort()).sourceOf('COMMS_TEMPLATE', '*.otp', 'text');
    expect(src).toMatchObject({ entityKey: '*.otp' });
    const out = await svcWith(remotePort(), prisma).saveDraft(EDITOR, { entity: 'COMMS_TEMPLATE', entityKey: '*.otp', field: 'text', language: 'fr', text: src!.en });
    expect(out).toMatchObject({ entityKey: '*.otp', language: 'fr' });
  });
  it('IR 1300Z: an odd editor entityKey ends as 404 SOURCE_NOT_FOUND, never a port 400; the port is not called for it', async () => {
    const activeTemplate = jest.fn(async () => ({ template: null, asOf: '2026-12-29T00:00:00.000Z' }));
    await expect(svc(portOf(activeTemplate)).sourceOf('COMMS_TEMPLATE', 'bad key!', 'text')).resolves.toBeUndefined();
    expect(activeTemplate).not.toHaveBeenCalled();
    const { prisma } = draftPrisma();
    await expect(svcWith(portOf(activeTemplate), prisma).saveDraft(EDITOR, { entity: 'COMMS_TEMPLATE', entityKey: 'bad key!', field: 'text', language: 'fr', text: 'x' })).rejects.toMatchObject({ code: 'SOURCE_NOT_FOUND' });
  });

});