import { describe, expect, it, beforeEach, afterEach } from '@jest/globals';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONTROL_CENTER_EXPORT_TTL_HOURS,
  CONTROL_CENTER_EXPORT_TTL_MS,
  buildExportAuditMetadata,
  clearExportArtifactsForTests,
  exportExpiresAt,
  exportSizeClass,
  forgetExportArtifactCacheForTests,
  getExportArtifact,
  isExportExpired,
  issueExportDownloadToken,
  putExportArtifact,
  revokeExportArtifact,
  revokeExportArtifactsForActor,
  verifyExportDownloadToken,
} from './control-center-export-ttl';
import {
  durableExportStorageEnabled,
  exportArtifactStorageKey,
  readDurableExportArtifact,
} from './control-center-export-durable';

describe('Control Center export TTL + download audit (P0 §24 / §38-O)', () => {
  const prevStorageDir = process.env.STORAGE_LOCAL_DIR;
  const prevStorageMode = process.env.STORAGE_MODE;
  let tmpRoot: string;

  beforeEach(async () => {
    tmpRoot = mkdtempSync(join(tmpdir(), 'kx-cc-export-'));
    process.env.STORAGE_LOCAL_DIR = tmpRoot;
    process.env.STORAGE_MODE = 'local';
    await clearExportArtifactsForTests();
  });

  afterEach(async () => {
    await clearExportArtifactsForTests();
    if (prevStorageDir === undefined) delete process.env.STORAGE_LOCAL_DIR;
    else process.env.STORAGE_LOCAL_DIR = prevStorageDir;
    if (prevStorageMode === undefined) delete process.env.STORAGE_MODE;
    else process.env.STORAGE_MODE = prevStorageMode;
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it('documents TTL in hours (not days)', () => {
    expect(CONTROL_CENTER_EXPORT_TTL_HOURS).toBe(4);
    expect(CONTROL_CENTER_EXPORT_TTL_MS).toBe(4 * 60 * 60 * 1000);
    expect(CONTROL_CENTER_EXPORT_TTL_HOURS).toBeLessThan(24);
  });

  it('exportExpiresAt / isExportExpired respect the documented window', () => {
    const now = new Date('2026-12-13T10:00:00.000Z');
    const exp = exportExpiresAt(now);
    expect(exp.toISOString()).toBe('2026-12-13T14:00:00.000Z');
    expect(isExportExpired(exp, now)).toBe(false);
    expect(isExportExpired(exp, new Date('2026-12-13T13:59:59.000Z'))).toBe(false);
    expect(isExportExpired(exp, new Date('2026-12-13T14:00:00.000Z'))).toBe(true);
    expect(isExportExpired('not-a-date', now)).toBe(true);
  });

  it('exportSizeClass buckets by byte length', () => {
    expect(exportSizeClass(0)).toBe('XS');
    expect(exportSizeClass(10_239)).toBe('XS');
    expect(exportSizeClass(10_240)).toBe('S');
    expect(exportSizeClass(102_399)).toBe('S');
    expect(exportSizeClass(102_400)).toBe('M');
    expect(exportSizeClass(1_048_575)).toBe('M');
    expect(exportSizeClass(1_048_576)).toBe('L');
    expect(exportSizeClass(10_485_759)).toBe('L');
    expect(exportSizeClass(10_485_760)).toBe('XL');
  });

  it('buildExportAuditMetadata shape: actor/scope/rows/sizeClass — no PHI/payload', () => {
    const meta = buildExportAuditMetadata({
      exportId: 'cxe_test',
      scope: 'leads',
      rows: 12,
      byteLength: 50_000,
      expiresAt: new Date('2026-12-13T14:00:00.000Z'),
      outcome: 'GENERATED',
      truncated: false,
      markets: ['EG'],
    });
    expect(meta).toEqual({
      exportId: 'cxe_test',
      scope: 'leads',
      rows: 12,
      sizeClass: 'S',
      byteLength: 50_000,
      truncated: false,
      markets: ['EG'],
      expiresAt: '2026-12-13T14:00:00.000Z',
      ttlHours: 4,
      outcome: 'GENERATED',
    });
    const blob = JSON.stringify(meta);
    expect(blob).not.toMatch(/phone|email|contact|HYPERLINK|@|\+20/i);
    expect(Object.keys(meta).sort()).toEqual(
      ['byteLength', 'expiresAt', 'exportId', 'markets', 'outcome', 'rows', 'scope', 'sizeClass', 'truncated', 'ttlHours'].sort(),
    );
  });

  it('signed download token verifies then expires', () => {
    const expiresAt = new Date(Date.now() + 60_000);
    const { token } = issueExportDownloadToken({
      exportId: 'cxe_abc',
      scope: 'leads',
      actor: 'ops_1',
      expiresAt,
    });
    const ok = verifyExportDownloadToken(token);
    expect(ok.ok).toBe(true);
    if (ok.ok) {
      expect(ok.claims.eid).toBe('cxe_abc');
      expect(ok.claims.actor).toBe('ops_1');
      expect(ok.claims.scope).toBe('leads');
    }
    expect(verifyExportDownloadToken('garbage')).toEqual({ ok: false, reason: 'MALFORMED' });
    const tampered = token.slice(0, -2) + 'xx';
    expect(verifyExportDownloadToken(tampered).ok).toBe(false);
    const past = issueExportDownloadToken({
      exportId: 'cxe_old',
      scope: 'leads',
      actor: 'ops_1',
      expiresAt: new Date(Date.now() - 1000),
    });
    expect(verifyExportDownloadToken(past.token)).toEqual({ ok: false, reason: 'EXPIRED' });
  });

  it('artifact registry drops expired bodies from L1 and durable store (no warehouse)', async () => {
    const createdAt = new Date('2026-12-13T10:00:00.000Z');
    const art = await putExportArtifact({
      scope: 'leads',
      actor: 'ops_1',
      filename: 'x.csv',
      contentType: 'text/csv',
      body: 'a,b\n1,2\n',
      rows: 1,
      truncated: false,
      markets: ['EG'],
      createdAt,
      expiresAt: exportExpiresAt(createdAt),
    });
    expect((await getExportArtifact(art.id, new Date('2026-12-13T13:00:00.000Z')))?.rows).toBe(1);
    expect(await getExportArtifact(art.id, new Date('2026-12-13T14:00:00.000Z'))).toBeNull();
    expect(await readDurableExportArtifact(art.id)).toBeNull();
  });

  it('getExportArtifact hydrates from durable object storage after L1 miss', async () => {
    expect(durableExportStorageEnabled()).toBe(true);
    const art = await putExportArtifact({
      scope: 'leads',
      actor: 'ops_1',
      filename: 'y.csv',
      contentType: 'text/csv',
      body: 'ref\nSYN-1\n',
      rows: 1,
      truncated: false,
      markets: ['EG'],
    });
    expect(exportArtifactStorageKey(art.id)).toBe(`control-center/exports/${art.id}`);
    forgetExportArtifactCacheForTests();
    const hydrated = await getExportArtifact(art.id);
    expect(hydrated?.body).toBe('ref\nSYN-1\n');
    expect(hydrated?.actor).toBe('ops_1');
    expect(hydrated?.rows).toBe(1);
  });

  it('revokeExportArtifact removes L1 and durable files', async () => {
    const art = await putExportArtifact({
      scope: 'leads',
      actor: 'ops_2',
      filename: 'z.csv',
      contentType: 'text/csv',
      body: 'col\n1\n',
      rows: 1,
      truncated: false,
      markets: ['EG'],
    });
    expect((await readDurableExportArtifact(art.id))?.body).toBe('col\n1\n');
    expect(await revokeExportArtifact(art.id)).toBe(true);
    expect(await getExportArtifact(art.id)).toBeNull();
    expect(await readDurableExportArtifact(art.id)).toBeNull();
  });

  it('revokeExportArtifactsForActor removes durable bodies for that actor only', async () => {
    const a = await putExportArtifact({
      scope: 'leads',
      actor: 'ops_a',
      filename: 'a.csv',
      contentType: 'text/csv',
      body: 'a\n',
      rows: 1,
      truncated: false,
      markets: ['EG'],
    });
    const b = await putExportArtifact({
      scope: 'leads',
      actor: 'ops_b',
      filename: 'b.csv',
      contentType: 'text/csv',
      body: 'b\n',
      rows: 1,
      truncated: false,
      markets: ['EG'],
    });
    expect(await revokeExportArtifactsForActor('ops_a')).toBeGreaterThanOrEqual(1);
    expect(await getExportArtifact(a.id)).toBeNull();
    expect((await getExportArtifact(b.id))?.actor).toBe('ops_b');
  });
});
