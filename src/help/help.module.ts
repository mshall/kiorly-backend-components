import { Module, type OnModuleInit } from '@nestjs/common';
import { registerContentSources, type SourceItem } from '../content-i18n/content-i18n-sources-public';
import { sectionsToMarkdown, type HelpBundle } from './help-content';
import { HELP_BUNDLE as BUNDLE } from './content/help-bundle.generated';
import { HELP_MEDIA_STORE } from './content/help-media.generated';
import { HELP_BUNDLE, HELP_MEDIA, HelpService } from './help.service';
import { HelpController } from './help.controller';

/**
 * Registers every article field as a translatable source of the EXISTING translation workflow (entity HELP_ARTICLE): fr and es edits are drafted, reviewed by a
 * different person, published, rolled back or withdrawn there. Security-domain articles are registered as `legal` (critical): they can only be shown as
 * reviewed text after a native and domain-owner approval. This never touches the public CMS: CMS_DOCUMENT and SEO_SETTING are different entities.
 */
export function helpSourceItems(bundle: HelpBundle): SourceItem[] {
  const out: SourceItem[] = [];
  for (const a of bundle.articles) {
    const en = a.content.en; if (!en) continue;
    const domain: SourceItem['domain'] = a.domain === 'security' ? 'legal' : a.domain;
    const review = a.humanReviewRequired ? ('NEEDS_NATIVE_REVIEW' as const) : ('MACHINE_DRAFT' as const);
    const fields: Array<[string, (c: { title: string; summary: string; sections: Array<{ id: string; heading: string; body: string }> }) => string, number]> = [
      ['title', (c) => c.title, 300], ['summary', (c) => c.summary, 600], ['body', (c) => sectionsToMarkdown(c.sections), 60_000],
    ];
    for (const [field, pick, maxLength] of fields) {
      const item: SourceItem = { entity: 'HELP_ARTICLE', entityKey: a.articleId, field, en: pick(en), ar: a.content.ar ? pick(a.content.ar) : null, domain, kind: 'plain', maxLength };
      for (const l of ['fr', 'es'] as const) { const c = a.content[l]; if (c) (item as unknown as Record<string, unknown>)[l] = { text: pick(c), review }; }
      out.push(item);
    }
  }
  return out;
}

@Module({
  controllers: [HelpController],
  providers: [HelpService, { provide: HELP_BUNDLE, useValue: BUNDLE }, { provide: HELP_MEDIA, useValue: HELP_MEDIA_STORE }],
  exports: [HelpService],
})
export class HelpModule implements OnModuleInit {
  onModuleInit(): void { registerContentSources('HELP_ARTICLE', () => helpSourceItems(BUNDLE)); }
}
