import {
  CMS_DAM_MALWARE_RESIDUAL,
  CMS_DAM_MAX_BYTES,
  CMS_DAM_SCAN_STATUSES,
  damObjectKey,
  damPdfHasActiveContent,
  decodeStrictBase64,
  normalizeDamFolder,
  normalizeDamTags,
  sniffDamBytes,
  validateDamUploadBytes,
} from './control-center-cms-dam';

describe('R10-09 / R11-03 CMS DAM pure rules', () => {
  it('normalizes folders and tags', () => {
    expect(normalizeDamFolder('/Brand/Hero')).toEqual({ ok: true, folder: '/brand/hero' });
    expect(normalizeDamFolder('../etc').ok).toBe(false);
    expect(normalizeDamTags(['Hero', 'hero', 'summer-25']).ok).toBe(true);
    expect(normalizeDamTags(['BAD TAG']).ok).toBe(false);
  });

  it('decodes strict base64 only', () => {
    const ok = decodeStrictBase64(Buffer.from('hello').toString('base64'));
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.bytes.toString()).toBe('hello');
    expect(decodeStrictBase64('@@@').ok).toBe(false);
  });

  it('sniffs PNG/JPEG and refuses exe + archives', () => {
    const png = Buffer.from('89504e470d0a1a0a00000000', 'hex');
    expect(sniffDamBytes(png).mime).toBe('image/png');
    const exe = Buffer.from('4d5a9000', 'hex');
    expect(sniffDamBytes(exe).mime).toBeNull();
    const zip = Buffer.from('504b030414000000', 'hex');
    expect(sniffDamBytes(zip)).toMatchObject({ sniffed: 'zip', mime: null });
  });

  it('validates upload bytes: signature + size + clinical + archive refusal', () => {
    const png = Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), Buffer.alloc(64, 1)]);
    const ok = validateDamUploadBytes({
      filename: 'hero.png',
      declaredMime: 'image/png',
      bytes: png,
    });
    expect(ok.ok).toBe(true);
    expect(ok.mimeType).toBe('image/png');

    const clinical = validateDamUploadBytes({
      filename: 'scan.dcm',
      declaredMime: 'image/png',
      bytes: png,
      clinicalAttachment: true,
    });
    expect(clinical.ok).toBe(false);

    const mismatch = validateDamUploadBytes({
      filename: 'hero.jpg',
      declaredMime: 'image/jpeg',
      bytes: png,
    });
    expect(mismatch.ok).toBe(false);
    expect(mismatch.issues.some((i) => i.code === 'MIME_MISMATCH')).toBe(true);

    const huge = validateDamUploadBytes({
      filename: 'huge.png',
      declaredMime: 'image/png',
      bytes: Buffer.concat([png, Buffer.alloc(CMS_DAM_MAX_BYTES)]),
    });
    expect(huge.ok).toBe(false);

    const archive = validateDamUploadBytes({
      filename: 'pack.zip',
      declaredMime: 'image/png',
      bytes: Buffer.from('504b0304140000000800', 'hex'),
    });
    expect(archive.ok).toBe(false);
    expect(archive.issues.some((i) => i.code === 'ARCHIVE_FORBIDDEN')).toBe(true);
  });

  it('refuses PDF active content', () => {
    const active = Buffer.from('%PDF-1.4\n1 0 obj<</JavaScript 2 0 R>>endobj\n');
    expect(damPdfHasActiveContent(active)).toBe(true);
    const refused = validateDamUploadBytes({
      filename: 'x.pdf',
      declaredMime: 'application/pdf',
      bytes: active,
    });
    expect(refused.ok).toBe(false);
    expect(refused.issues.some((i) => i.code === 'ACTIVE_CONTENT')).toBe(true);
  });

  it('builds durable object keys and documents ClamAV residual (not Mock-only)', () => {
    expect(damObjectKey({ product: 'marketplace', market: 'EG', assetId: 'cmsa_1', version: 2, ext: 'png' }))
      .toBe('control-center/cms-dam/marketplace/EG/cmsa_1/v2.png');
    expect(CMS_DAM_MALWARE_RESIDUAL).toMatch(/ClamAV Test adapter/);
    expect(CMS_DAM_MALWARE_RESIDUAL).toMatch(/NH-CMS-DAM-GUARDDUTY/);
    expect(CMS_DAM_MALWARE_RESIDUAL).not.toMatch(/MockMalwareScanner \/ noop/);
    expect(CMS_DAM_SCAN_STATUSES).toEqual([
      'UPLOADED', 'QUARANTINED', 'SCANNING', 'CLEAN', 'INFECTED', 'SCAN_FAILED', 'REJECTED',
    ]);
  });
});
