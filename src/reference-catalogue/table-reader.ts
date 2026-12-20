import { inflateRawSync } from 'node:zlib';

/** Reads an uploaded CSV, TSV or XLSX file into a header row and data rows of text. Pure functions, no I/O. The caller bounds the size of the buffer. */
export interface ReadTable { format: 'csv' | 'xlsx'; headers: string[]; rows: string[][]; delimiter?: string }
export class TableReadError extends Error { constructor(public readonly code: string, message: string) { super(message); } }

export const MAX_TABLE_ROWS = 300_000;
const MAX_INFLATED_BYTES = 200 * 1024 * 1024;

export function readTable(buf: Buffer, nameHint = ''): ReadTable {
  if (buf.length === 0) throw new TableReadError('EMPTY_FILE', 'The file is empty');
  const isZip = buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04;
  if (isZip) return { format: 'xlsx', ...splitHeader(readXlsx(buf)) };
  if (/\.xlsx$/i.test(nameHint)) throw new TableReadError('NOT_XLSX', 'The file is named .xlsx but is not a workbook');
  const { rows, delimiter } = parseCsv(buf.toString('utf8'));
  return { format: 'csv', delimiter, ...splitHeader(rows) };
}

function splitHeader(all: string[][]): { headers: string[]; rows: string[][] } {
  const nonEmpty = all.filter((r) => r.some((c) => c.trim() !== ''));
  if (nonEmpty.length === 0) throw new TableReadError('EMPTY_FILE', 'The file has no rows');
  const [headers, ...rows] = nonEmpty;
  if (rows.length > MAX_TABLE_ROWS) throw new TableReadError('TOO_MANY_ROWS', `The file has more than ${MAX_TABLE_ROWS} rows`);
  return { headers: headers!.map((h) => h.trim()), rows };
}

/** RFC 4180 style: quotes, doubled quotes, CRLF or LF, UTF-8 BOM. The delimiter (comma, semicolon or tab) is detected from the header line. */
export function parseCsv(text: string): { rows: string[][]; delimiter: string } {
  if (text.charCodeAt(0) === 0xfeff) text = text.slice(1);
  const firstLine = text.slice(0, Math.max(0, text.search(/\r?\n/)) || text.length);
  const count = (d: string) => { let n = 0, q = false; for (const ch of firstLine) { if (ch === '"') q = !q; else if (ch === d && !q) n++; } return n; };
  const delimiter = ([',', ';', '\t'] as const).map((d) => [d, count(d)] as const).sort((a, b) => b[1] - a[1])[0]![0];
  const rows: string[][] = [];
  let row: string[] = [], field = '', inQ = false;
  const n = text.length;
  for (let i = 0; i < n; i++) {
    const ch = text[i]!;
    if (inQ) {
      if (ch === '"') { if (text[i + 1] === '"') { field += '"'; i++; } else inQ = false; } else field += ch;
    } else if (ch === '"' && field === '') inQ = true;
    else if (ch === delimiter) { row.push(field); field = ''; }
    else if (ch === '\n' || ch === '\r') { if (ch === '\r' && text[i + 1] === '\n') i++; row.push(field); field = ''; rows.push(row); row = []; }
    else field += ch;
  }
  if (inQ) throw new TableReadError('BAD_CSV', 'A quoted value is not closed');
  if (field !== '' || row.length) { row.push(field); rows.push(row); }
  return { rows, delimiter };
}

// ───────────── minimal XLSX reader (first worksheet, text and numbers) ─────────────

interface ZipEntry { name: string; method: number; compSize: number; localOffset: number }

function zipEntries(buf: Buffer): Map<string, ZipEntry> {
  let eocd = -1;
  for (let i = buf.length - 22; i >= Math.max(0, buf.length - 65_557); i--) if (buf.readUInt32LE(i) === 0x06054b50) { eocd = i; break; }
  if (eocd < 0) throw new TableReadError('BAD_XLSX', 'Not a valid workbook (no zip directory)');
  const count = buf.readUInt16LE(eocd + 10); let p = buf.readUInt32LE(eocd + 16);
  const out = new Map<string, ZipEntry>();
  for (let i = 0; i < count; i++) {
    if (p + 46 > buf.length || buf.readUInt32LE(p) !== 0x02014b50) throw new TableReadError('BAD_XLSX', 'Not a valid workbook (bad directory entry)');
    const method = buf.readUInt16LE(p + 10), compSize = buf.readUInt32LE(p + 20), nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commLen = buf.readUInt16LE(p + 32), localOffset = buf.readUInt32LE(p + 42);
    const name = buf.toString('utf8', p + 46, p + 46 + nameLen);
    out.set(name, { name, method, compSize, localOffset });
    p += 46 + nameLen + extraLen + commLen;
  }
  return out;
}

function zipRead(buf: Buffer, e: ZipEntry): string {
  const p = e.localOffset;
  if (buf.readUInt32LE(p) !== 0x04034b50) throw new TableReadError('BAD_XLSX', 'Not a valid workbook (bad local header)');
  const start = p + 30 + buf.readUInt16LE(p + 26) + buf.readUInt16LE(p + 28);
  const data = buf.subarray(start, start + e.compSize);
  if (e.method === 0) return data.toString('utf8');
  if (e.method !== 8) throw new TableReadError('BAD_XLSX', 'Unsupported compression in the workbook');
  try { return inflateRawSync(data, { maxOutputLength: MAX_INFLATED_BYTES }).toString('utf8'); } catch { throw new TableReadError('BAD_XLSX', 'The workbook is damaged or too large when unpacked'); }
}

const decodeXml = (s: string) => s.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, g: string) => g[0] === '#' ? String.fromCodePoint(g[1] === 'x' ? parseInt(g.slice(2), 16) : parseInt(g.slice(1), 10)) : ({ amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" } as Record<string, string>)[g]!);
const textRuns = (xml: string) => { let out = ''; for (const m of xml.matchAll(/<t(?:\s[^>]*)?>([\s\S]*?)<\/t>/g)) out += m[1]; return decodeXml(out); };
const colIndex = (ref: string) => { let n = 0; for (const ch of ref.replace(/[0-9]/g, '')) n = n * 26 + (ch.charCodeAt(0) - 64); return n - 1; };

export function readXlsx(buf: Buffer): string[][] {
  const z = zipEntries(buf);
  const get = (n: string) => { const e = z.get(n); return e ? zipRead(buf, e) : null; };
  const wb = get('xl/workbook.xml');
  if (!wb) throw new TableReadError('NOT_XLSX', 'The archive is not an Excel workbook');
  let sheetPath = 'xl/worksheets/sheet1.xml';
  const first = /<sheet\b[^>]*\br:id="([^"]+)"/.exec(wb);
  const rels = get('xl/_rels/workbook.xml.rels');
  if (first && rels) {
    for (const m of rels.matchAll(/<Relationship\b[^>]*>/g)) {
      if (new RegExp(`\\bId="${first[1]}"`).test(m[0])) { const t = /\bTarget="([^"]+)"/.exec(m[0]); if (t) sheetPath = t[1]!.startsWith('/') ? t[1]!.slice(1) : `xl/${t[1]}`; }
    }
  }
  const sheet = get(sheetPath);
  if (!sheet) throw new TableReadError('BAD_XLSX', 'The first worksheet could not be found');
  const shared: string[] = [];
  const ss = get('xl/sharedStrings.xml');
  if (ss) for (const m of ss.matchAll(/<si\b[^>]*>([\s\S]*?)<\/si>/g)) shared.push(textRuns(m[1]!.replace(/<rPh\b[\s\S]*?<\/rPh>/g, '')));
  const rows: string[][] = [];
  for (const rm of sheet.matchAll(/<row\b[^>]*>([\s\S]*?)<\/row>/g)) {
    const row: string[] = [];
    for (const cm of rm[1]!.matchAll(/<c\b([^>]*?)(?:\/>|>([\s\S]*?)<\/c>)/g)) {
      const attrs = cm[1]!, body = cm[2] ?? '';
      const ref = /\br="([A-Z]+\d+)"/.exec(attrs)?.[1]; const t = /\bt="([^"]+)"/.exec(attrs)?.[1];
      let v = '';
      if (t === 's') v = shared[Number(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1])] ?? '';
      else if (t === 'inlineStr') v = textRuns(body);
      else if (t === 'b') v = /<v>1<\/v>/.test(body) ? 'TRUE' : 'FALSE';
      else v = decodeXml(/<v>([\s\S]*?)<\/v>/.exec(body)?.[1] ?? '');
      const idx = ref ? colIndex(ref) : row.length;
      while (row.length < idx) row.push('');
      row[idx] = v;
    }
    rows.push(row);
    if (rows.length > MAX_TABLE_ROWS + 5) throw new TableReadError('TOO_MANY_ROWS', `The sheet has more than ${MAX_TABLE_ROWS} rows`);
  }
  return rows;
}
