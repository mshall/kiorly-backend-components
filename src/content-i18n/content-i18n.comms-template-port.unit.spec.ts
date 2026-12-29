import 'reflect-metadata';
import type { CommsOwnerPort } from '../common/ports/comms-owner-port';
import '../comms/comms-templates.i18n'; // registers the in-code COMMS_TEMPLATE generic sources (`*.otp`, ...)
import { ContentI18nService } from './content-i18n.service';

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
});
