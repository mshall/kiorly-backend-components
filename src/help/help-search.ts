/**
 * Help search (pure). It is handed ONLY the articles the caller may read, so a result, a count or a snippet can never leak an unauthorized article.
 * Text is normalised for Arabic (diacritics, tatweel, alef and ya variants) and Latin (accents) so ar, en, fr and es all match without a search service.
 */
import type { HelpLangContent } from './help-content';

export function normalizeText(s: string): string {
  return s
    .normalize('NFKD')
    .replace(/[ً-ٰٟـ]/g, '') // Arabic diacritics + tatweel
    .replace(/[أإآ]/g, 'ا').replace(/ى/g, 'ي').replace(/ة/g, 'ه')
    .replace(/[̀-ͯ]/g, '') // Latin accents
    .toLowerCase();
}
export const tokensOf = (s: string): string[] => normalizeText(s).split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 2);

export interface SearchDoc { articleId: string; lang: string; content: HelpLangContent }
export interface SearchHit { articleId: string; lang: string; score: number; snippet: string; sectionId: string | null }

const stripMd = (s: string): string => s.replace(/[`*_>#|]/g, ' ').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').replace(/\s+/g, ' ').trim();

function snippetFor(text: string, terms: string[]): string {
  const clean = stripMd(text); const norm = normalizeText(clean);
  let at = -1; for (const t of terms) { const i = norm.indexOf(t); if (i >= 0 && (at < 0 || i < at)) at = i; }
  if (at < 0) return clean.slice(0, 160);
  // normalizeText can change length (NFKD); map back on the clean string approximately by the same offset.
  const start = Math.max(0, at - 60);
  return `${start > 0 ? '...' : ''}${clean.slice(start, start + 180)}${start + 180 < clean.length ? '...' : ''}`;
}

/** Rank documents for a query. Every query term must match somewhere (AND), title weighs most. */
export function searchDocs(docs: readonly SearchDoc[], query: string, limit = 20): SearchHit[] {
  const terms = [...new Set(tokensOf(query))].slice(0, 8);
  if (!terms.length) return [];
  const hits: SearchHit[] = [];
  for (const d of docs) {
    const title = normalizeText(d.content.title); const summary = normalizeText(d.content.summary);
    let score = 0; let best: { id: string; text: string; s: number } | null = null; let all = true;
    for (const t of terms) {
      let termScore = 0;
      if (title.includes(t)) termScore += 10;
      if (summary.includes(t)) termScore += 4;
      for (const sec of d.content.sections) {
        const body = normalizeText(`${sec.heading} ${sec.body}`);
        if (body.includes(t)) { termScore += 1; const s = (normalizeText(sec.heading).includes(t) ? 3 : 1); if (!best || s > best.s) best = { id: sec.id, text: sec.body, s }; }
      }
      if (!termScore) { all = false; break; }
      score += termScore;
    }
    if (!all) continue;
    hits.push({ articleId: d.articleId, lang: d.lang, score, sectionId: best?.id ?? null, snippet: best ? snippetFor(best.text, terms) : stripMd(d.content.summary).slice(0, 160) });
  }
  return hits.sort((a, b) => b.score - a.score || a.articleId.localeCompare(b.articleId)).slice(0, limit);
}
