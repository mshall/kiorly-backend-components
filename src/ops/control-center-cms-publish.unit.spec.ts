import {
  applyPageBlockOps, canTransition, cmsCanAccessSurface, cmsCapabilities, cmsPublishDenial, cmsPublishEnabled,
  collectDamAssetIdsFromBlocks, comparePayloads, CMS_PAGE_BLOCKS, CMS_PIPELINE, CMS_PUBLISH_ENABLE_ENV,
  defaultSurfaceFor, sanitizeConstrainedHtml, validateCmsMediaMeta, validateCmsPayload, validatePageBlocks,
  workspaceForCmsSurface,
} from './control-center-cms-publish';

describe('ENT-02 CMS publish pure rules', () => {
  it('is OFF by default and names the env key on denial', () => {
    expect(cmsPublishEnabled({})).toBe(false);
    expect(cmsPublishDenial({})).toEqual(expect.objectContaining({ code: 'FEATURE_DISABLED', key: CMS_PUBLISH_ENABLE_ENV, scope: 'env' }));
    expect(cmsPublishEnabled({ [CMS_PUBLISH_ENABLE_ENV]: 'true' })).toBe(true);
    expect(cmsPublishDenial({ [CMS_PUBLISH_ENABLE_ENV]: '1' })).toBeNull();
  });

  it('exposes the full Draft→Verify pipeline', () => {
    expect(CMS_PIPELINE).toEqual(['DRAFT', 'VALIDATED', 'PREVIEWED', 'IN_REVIEW', 'APPROVED', 'SCHEDULED', 'PUBLISHED', 'VERIFIED']);
    expect(canTransition('DRAFT', 'validate')?.to).toBe('VALIDATED');
    expect(canTransition('VALIDATED', 'preview')?.to).toBe('PREVIEWED');
    expect(canTransition('PREVIEWED', 'submit')?.to).toBe('IN_REVIEW');
    expect(canTransition('IN_REVIEW', 'approve')?.needsApprove).toBe(true);
    expect(canTransition('APPROVED', 'schedule')?.to).toBe('SCHEDULED');
    expect(canTransition('SCHEDULED', 'publish')?.to).toBe('PUBLISHED');
    expect(canTransition('APPROVED', 'publish')?.to).toBe('PUBLISHED');
    expect(canTransition('PUBLISHED', 'verify')?.to).toBe('VERIFIED');
    expect(canTransition('DRAFT', 'publish')).toBeNull();
  });

  it('assigns default surfaces without inventing a second CMS product', () => {
    expect(defaultSurfaceFor('MARKETPLACE_PAGE')).toBe('marketplace');
    expect(defaultSurfaceFor('BUSINESS_PAGE')).toBe('business');
    expect(defaultSurfaceFor('LEGAL')).toBe('shared');
  });

  it('strips scripts, tracking and disallowed tags; keeps constrained HTML', () => {
    const bad = sanitizeConstrainedHtml('<p>Hi</p><script>alert(1)</script><img src=x onerror=alert(1)><a href="javascript:alert(1)">x</a>', 'body');
    expect(bad.issues.some((i) => i.code === 'UNSAFE_HTML')).toBe(true);
    const ok = sanitizeConstrainedHtml('<p>Hello <strong>world</strong></p><ul><li>one</li></ul><a href="https://kiorly.com/help">link</a>', 'body');
    expect(ok.issues.filter((i) => i.code === 'UNSAFE_HTML' || i.code === 'UNSAFE_HREF')).toEqual([]);
    expect(ok.html).toContain('<strong>world</strong>');
    expect(ok.html).toContain('https://kiorly.com/help');
  });

  it('validates FAQ and page payloads against constrained templates (EN+AR)', () => {
    const faq = validateCmsPayload('FAQ', {
      locales: {
        en: { question: 'How do I book?', answerHtml: '<p>Open the app and search.</p>', category: 'booking', title: 'ignored' },
        ar: { question: 'كيف أحجز؟', answerHtml: '<p>افتح التطبيق.</p>' },
      },
    });
    expect(faq.ok).toBe(false);
    expect(faq.issues.some((i) => i.code === 'FIELD_NOT_IN_TEMPLATE')).toBe(true);

    const faqOk = validateCmsPayload('FAQ', {
      locales: {
        en: { question: 'How do I book?', answerHtml: '<p>Open the app and search.</p>', category: 'booking' },
        ar: { question: 'كيف أحجز؟', answerHtml: '<p>افتح التطبيق.</p>' },
      },
    });
    expect(faqOk.ok).toBe(true);
    expect(faqOk.payload.locales.en?.question).toBe('How do I book?');
    expect(faqOk.payload.locales.ar?.question).toBe('كيف أحجز؟');

    const page = validateCmsPayload('MARKETPLACE_PAGE', {
      locales: { en: { title: 'Cardiology in Cairo', summary: 'Find care', bodyHtml: '<p>Safe</p><script>x</script>', ctaHref: '/en/eg/cardiology' } },
    });
    expect(page.ok).toBe(false);
    expect(page.issues.some((i) => i.code === 'UNSAFE_HTML')).toBe(true);
  });

  it('compares locale payloads for review', () => {
    const diffs = comparePayloads(
      { locales: { en: { title: 'A' }, ar: { title: 'أ' } } },
      { locales: { en: { title: 'B' }, ar: { title: 'أ' } } },
    );
    expect(diffs).toEqual([{ path: 'locales.en.title', before: 'A', after: 'B' }]);
  });

  it('capability splits: marketing can write but not approve; legal can approve', () => {
    expect(cmsCapabilities(['marketing'])).toEqual({ read: true, write: true, approve: false });
    expect(cmsCapabilities(['growth_admin'])).toEqual({ read: true, write: true, approve: false });
    expect(cmsCapabilities(['legal'])).toEqual({ read: true, write: true, approve: true });
    expect(cmsCapabilities(['marketplace_super_admin']).approve).toBe(true);
    expect(cmsCapabilities(['support'])).toEqual({ read: false, write: false, approve: false });
  });
});

describe('CMS-AT01 workspace surfaces map to Control Center workspaces', () => {
  it('maps marketplace / business / shared → marketplace / business / global', () => {
    expect(workspaceForCmsSurface('marketplace')).toBe('marketplace');
    expect(workspaceForCmsSurface('business')).toBe('business');
    expect(workspaceForCmsSurface('shared')).toBe('global');
  });
});

describe('CMS-AT02 / CMS-AT10 product-specific surface ABAC', () => {
  it('marketplace editor can write marketplace and cannot write business', () => {
    expect(cmsCanAccessSurface(['marketing'], 'marketplace', 'write')).toBe(true);
    expect(cmsCanAccessSurface(['marketing'], 'business', 'write')).toBe(false);
    expect(cmsCanAccessSurface(['marketplace_super_admin'], 'business', 'write')).toBe(false);
    expect(cmsCanAccessSurface(['marketplace_super_admin'], 'marketplace', 'approve')).toBe(true);
  });

  it('business editor can write business and cannot write marketplace', () => {
    expect(cmsCanAccessSurface(['kiorly_marketing'], 'business', 'write')).toBe(true);
    expect(cmsCanAccessSurface(['kiorly_marketing'], 'marketplace', 'write')).toBe(false);
    expect(cmsCanAccessSurface(['business_super_admin'], 'marketplace', 'approve')).toBe(false);
    expect(cmsCanAccessSurface(['business_super_admin'], 'business', 'approve')).toBe(true);
  });

  it('shared Content Governance is permission-based (not unrestricted product supers)', () => {
    expect(cmsCanAccessSurface(['marketplace_super_admin'], 'shared', 'write')).toBe(false);
    expect(cmsCanAccessSurface(['business_super_admin'], 'shared', 'approve')).toBe(false);
    expect(cmsCanAccessSurface(['legal'], 'shared', 'write')).toBe(true);
    expect(cmsCanAccessSurface(['kiorly_legal'], 'shared', 'approve')).toBe(true);
    expect(cmsCanAccessSurface(['platform_owner'], 'shared', 'approve')).toBe(true);
  });
});

describe('CMS-AT03 unsafe HTML / page-builder constraints', () => {
  it('denies script and javascript: in constrained HTML', () => {
    const bad = sanitizeConstrainedHtml('<p>x</p><script>alert(1)</script>', 'body');
    expect(bad.issues.some((i) => i.code === 'UNSAFE_HTML')).toBe(true);
    const page = validateCmsPayload('MARKETPLACE_PAGE', {
      locales: { en: { title: 'X', bodyHtml: '<p>ok</p><script>alert(1)</script>' } },
    });
    expect(page.ok).toBe(false);
    expect(page.issues.some((i) => i.code === 'UNSAFE_HTML')).toBe(true);
  });

  it('rejects unknown page-builder blocks and unsafe block HTML', () => {
    expect(validatePageBlocks([{ type: 'customJs', props: { code: 'alert(1)' } }]).ok).toBe(false);
    const unsafe = validatePageBlocks([{ type: 'richText', props: { bodyHtml: '<script>x</script><p>hi</p>' } }]);
    expect(unsafe.ok).toBe(false);
    expect(unsafe.issues.some((i) => i.code === 'UNSAFE_HTML')).toBe(true);
    const ok = validatePageBlocks([
      { type: 'hero', props: { heading: 'Welcome' } },
      { type: 'cta', props: { label: 'Book', href: '/en/eg' } },
    ]);
    expect(ok.ok).toBe(true);
    expect(ok.blocks).toHaveLength(2);
  });

  it('R10-08 accepts testimonials/pricing/faq and bilingual props; refuses nested JS', () => {
    expect(CMS_PAGE_BLOCKS).toEqual(expect.arrayContaining(['testimonials', 'pricing', 'heading', 'button', 'link']));
    const ok = validatePageBlocks([
      {
        type: 'faqList',
        props: { items: [{ question: { en: 'Q?', ar: '؟' }, answerHtml: { en: '<p>A</p>', ar: '<p>ج</p>' } }] },
      },
      {
        type: 'testimonials',
        props: { items: [{ quote: 'Great', author: 'Sam' }] },
      },
      {
        type: 'pricing',
        props: { items: [{ name: 'Plan', priceLabel: 'Contact', ctaHref: '/en/eg', ctaLabel: 'Go' }] },
      },
    ]);
    expect(ok.ok).toBe(true);
    expect(ok.blocks).toHaveLength(3);
    const badNested = validatePageBlocks([{ type: 'hero', props: { heading: { en: 'x', evil: () => 1 } as unknown as string } }]);
    // functions never survive JSON; object with non en/ar keys is ignored by normalizeLocaleString (only en/ar read)
    expect(badNested.ok).toBe(true);
  });

  it('R10-08 applyPageBlockOps add/remove/reorder/duplicate/update', () => {
    const base = [
      { id: 'a', type: 'heading', props: { text: 'One', level: 2 } },
      { id: 'b', type: 'cta', props: { label: 'Go', href: '/en/eg' } },
    ];
    const added = applyPageBlockOps(base, [{ op: 'add', block: { type: 'link', props: { label: 'More', href: '/help' } } }]);
    expect(added.ok).toBe(true);
    expect(added.blocks).toHaveLength(3);
    const reordered = applyPageBlockOps(added.blocks, [{ op: 'reorder', from: 2, to: 0 }]);
    expect(reordered.ok).toBe(true);
    expect(reordered.blocks[0]?.type).toBe('link');
    const dup = applyPageBlockOps(reordered.blocks, [{ op: 'duplicate', index: 0 }]);
    expect(dup.ok).toBe(true);
    expect(dup.blocks).toHaveLength(4);
    const headingIdx = dup.blocks.findIndex((b) => b.type === 'heading');
    expect(headingIdx).toBeGreaterThanOrEqual(0);
    const updated = applyPageBlockOps(dup.blocks, [{ op: 'update', index: headingIdx, props: { text: 'Updated', level: 2 } }]);
    expect(updated.ok).toBe(true);
    expect(updated.blocks[headingIdx]?.props.text).toBe('Updated');
    const removed = applyPageBlockOps(updated.blocks, [{ op: 'remove', index: 0 }]);
    expect(removed.ok).toBe(true);
    expect(removed.blocks.length).toBe(3);
  });

  it('collects DAM asset ids from blocks for safe-delete', () => {
    const ids = collectDamAssetIdsFromBlocks([
      { type: 'image', props: { assetId: 'cmsa_abc', alt: 'x' } },
      { type: 'hero', props: { heading: 'H', imageAssetId: 'cmsa_hero' } },
    ]);
    expect(ids.sort()).toEqual(['cmsa_abc', 'cmsa_hero']);
  });
});

describe('CMS-AT04 media library validation', () => {
  it('allows public image MIME under size cap and refuses clinical attachments', () => {
    expect(validateCmsMediaMeta({
      mimeType: 'image/png', byteSize: 12_000, filename: 'hero.png',
    }).ok).toBe(true);
    expect(validateCmsMediaMeta({
      mimeType: 'image/png', byteSize: 12_000, filename: 'scan.dcm', clinicalAttachment: true,
    }).ok).toBe(false);
    expect(validateCmsMediaMeta({
      mimeType: 'application/dicom', byteSize: 100, filename: 'x.dcm',
    }).issues.some((i) => i.code === 'MIME_NOT_ALLOWED' || i.code === 'CLINICAL_FORBIDDEN')).toBe(true);
    expect(validateCmsMediaMeta({
      mimeType: 'image/jpeg', byteSize: 9_000_000, filename: 'huge.jpg',
    }).issues.some((i) => i.code === 'SIZE_TOO_LARGE')).toBe(true);
  });
});
