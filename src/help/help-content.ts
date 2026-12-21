/** Shape of the generated help bundle (tools/help/build-help.mjs writes content/help-bundle.generated.ts) and language helpers. Pure. */
import type { ArticleRequires } from './help-authz';

export interface HelpSection { id: string; heading: string; body: string }
export interface HelpLangContent { title: string; summary: string; sections: HelpSection[] }
export interface HelpMedia { id: string; file: string; alt: Record<string, string>; callouts: Array<{ n: number; label: Record<string, string> }>; capturedFrom?: string }
export type HelpKind = 'feature' | 'guide' | 'faq' | 'glossary' | 'troubleshooting' | 'release-notes';
export type HelpLifecycle = 'draft' | 'in_review' | 'approved' | 'published' | 'archived';

export interface HelpArticleSource {
  articleId: string;
  featureId: string;
  alsoFeatureIds: string[];
  kind: HelpKind;
  workspace: 'global' | 'marketplace' | 'business' | 'any';
  requires: ArticleRequires;
  /** Informational only (shown as "typically used by"); never an authorization input. */
  supportedRoles: string[];
  availability: { status: 'available' | 'flagged' | 'partial' | 'planned'; envFlag?: string; note?: string };
  languages: string[];
  version: string;
  lastVerified: string;
  lastVerifiedAppVersion: string;
  route: string | null;
  testScenarioId: string | null;
  domain: 'ui' | 'financial' | 'legal' | 'clinical' | 'security';
  humanReviewRequired: boolean;
  status: HelpLifecycle;
  reviewStatus: Record<string, string>;
  related: string[];
  roleFamily?: string;
  media: HelpMedia[];
  content: Record<string, HelpLangContent>;
  sourceHash: Record<string, string>;
}

export interface HelpBundle {
  schemaVersion: 1;
  appVersion: string;
  languages: Record<string, { dir: 'ltr' | 'rtl'; review: string; source?: boolean }>;
  articles: HelpArticleSource[];
}

export const SOURCE_LANGUAGE = 'en';
export const NATIVE_ENTITY = 'HELP_ARTICLE';
/** Fields of an article that the existing translation workflow (ContentTranslation, fr and es) can override. */
export const TRANSLATABLE_FIELDS = ['title', 'summary', 'body'] as const;

/** Fallback chain: the requested language, then English. A language that is not registered falls back to English too. */
export function languageChain(lang: string | undefined, known: Record<string, unknown>): string[] {
  const l = (lang ?? SOURCE_LANGUAGE).toLowerCase().split(/[-_]/)[0]!;
  return [...new Set([l in known ? l : SOURCE_LANGUAGE, SOURCE_LANGUAGE])];
}

/** Serialise one language of an article to a single markdown text (the `body` field of the translation workflow, and the export format). */
export function sectionsToMarkdown(sections: readonly HelpSection[]): string {
  return sections.map((s) => `## ${s.heading} {#${s.id}}\n\n${s.body}`).join('\n\n');
}
export function markdownToSections(md: string): HelpSection[] {
  const out: HelpSection[] = []; let cur: { id: string; heading: string; body: string[] } | null = null;
  for (const line of md.replace(/\r\n/g, '\n').split('\n')) {
    const m = /^##\s+(.*?)\s*\{#([a-z][a-z0-9-]*)\}\s*$/.exec(line);
    if (m) { cur = { id: m[2]!, heading: m[1]!, body: [] }; out.push(cur as unknown as HelpSection); continue; }
    cur?.body.push(line);
  }
  return (out as unknown as Array<{ id: string; heading: string; body: string[] }>).map((s) => ({ id: s.id, heading: s.heading, body: s.body.join('\n').trim() }));
}
