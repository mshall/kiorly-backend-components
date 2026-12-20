import { PassportSdkError } from './errors';
/** Opaque cursor pagination: stable ordering by (sortKey, id), bounded page size, tamper-evident cursor is NOT a security boundary (the server re-applies tenant scope on every page). */
export const DEFAULT_PAGE = 20; export const MAX_PAGE = 50;
export interface Page<T> { items: T[]; nextCursor?: string }
export const encodeCursor = (o: { s: string; id: string }): string => Buffer.from(JSON.stringify(o)).toString('base64url');
export function decodeCursor(c: string | undefined): { s: string; id: string } | null {
  if (!c) return null;
  try { const o = JSON.parse(Buffer.from(c, 'base64url').toString('utf8')); if (typeof o?.s === 'string' && typeof o?.id === 'string') return o; } catch { /* fallthrough */ }
  throw new PassportSdkError('VALIDATION_FAILED', { message: 'Invalid cursor' });
}
export function paginate<T extends { id: string }>(rows: readonly T[], sortKey: (t: T) => string, cursor: string | undefined, limit = DEFAULT_PAGE): Page<T> {
  const n = Math.min(Math.max(1, Math.floor(limit)), MAX_PAGE);
  const sorted = [...rows].sort((a, b) => (sortKey(a) < sortKey(b) ? -1 : sortKey(a) > sortKey(b) ? 1 : a.id < b.id ? -1 : 1));
  const c = decodeCursor(cursor);
  const rest = c ? sorted.filter((r) => sortKey(r) > c.s || (sortKey(r) === c.s && r.id > c.id)) : sorted;
  const items = rest.slice(0, n);
  const last = items[items.length - 1];
  return { items, ...(rest.length > n && last ? { nextCursor: encodeCursor({ s: sortKey(last), id: last.id }) } : {}) };
}
export async function* iteratePages<T>(fetchPage: (cursor?: string) => Promise<Page<T>>, maxPages = 1000): AsyncGenerator<T> {
  let cursor: string | undefined; let n = 0;
  do { const p = await fetchPage(cursor); for (const i of p.items) yield i; cursor = p.nextCursor; n++; } while (cursor && n < maxPages);
}
