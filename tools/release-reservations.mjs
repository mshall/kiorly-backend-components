#!/usr/bin/env node
// Release coordination: fails when two sources (main + open PRs) reserve the same package+version
// for different holders. Pure functions are unit-tested; the CLI is a thin wrapper.
//   node tools/release-reservations.mjs                 check docs/RELEASES.md alone
//   node tools/release-reservations.mjs --open-prs      also compare against every open PR head (needs gh)
//   node tools/release-reservations.mjs --sources a.md b.md   compare explicit files (offline)
import { readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';

const START = '<!-- reservations:start -->';
const END = '<!-- reservations:end -->';
const SEMVER = /^\d+\.\d+\.\d+$/;
const BUMPS = new Set(['patch', 'minor', 'major']);

export function parseReservations(text) {
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  if (s < 0 || e < s) return [];
  const rows = [];
  for (const line of text.slice(s + START.length, e).split('\n')) {
    const cells = line.split('|').map((c) => c.trim());
    if (cells.length < 6 || cells[0] !== '' || /^-+$/.test(cells[1]) || cells[1] === 'package') continue;
    const [, pkg, version, holder, status] = cells;
    if (!SEMVER.test(version)) throw new Error(`reservation for ${pkg}: "${version}" is not semver (x.y.z)`);
    rows.push({ pkg, version, holder, status });
  }
  return rows;
}

// sources: [{ source, text }]. A duplicate = same package+version held by different holders.
export function findDuplicateReservations(sources) {
  const byKey = new Map();
  for (const { source, text } of sources) {
    for (const r of parseReservations(text)) {
      const key = `${r.pkg}@${r.version}`;
      const entry = byKey.get(key) ?? { pkg: r.pkg, version: r.version, holders: new Set(), sources: new Set() };
      entry.holders.add(r.holder);
      entry.sources.add(source);
      byKey.set(key, entry);
    }
  }
  return [...byKey.values()]
    .filter((x) => x.holders.size > 1)
    .map((x) => ({ pkg: x.pkg, version: x.version, holders: [...x.holders], sources: [...x.sources] }));
}

export function parseFragment(text) {
  const [head, ...rest] = text.split(/\n\s*\n/);
  const meta = Object.fromEntries(head.split('\n').map((l) => l.split(/:\s*/, 2)).filter((p) => p.length === 2));
  if (!meta.package) throw new Error('fragment needs a "package:" line');
  if (!BUMPS.has(meta.bump)) throw new Error('fragment needs "bump: patch|minor|major"');
  const body = rest.join('\n\n').trim();
  if (!body) throw new Error('fragment needs a body');
  return { pkg: meta.package, bump: meta.bump, body };
}

function gh(args) {
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
}

function openPrSources() {
  const prs = JSON.parse(gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,headRefOid']));
  const out = [];
  for (const pr of prs) {
    try {
      const text = gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/{owner}/{repo}/contents/docs/RELEASES.md?ref=${pr.headRefOid}`]);
      out.push({ source: `PR ${pr.number}`, text });
    } catch { /* PR without docs/RELEASES.md reserves nothing */ }
  }
  return out;
}

function main(argv) {
  const sources = [];
  const i = argv.indexOf('--sources');
  if (i >= 0) for (const f of argv.slice(i + 1)) sources.push({ source: f, text: readFileSync(f, 'utf8') });
  else sources.push({ source: 'docs/RELEASES.md', text: readFileSync('docs/RELEASES.md', 'utf8') });
  if (argv.includes('--open-prs')) sources.push(...openPrSources());
  const dups = findDuplicateReservations(sources);
  for (const d of dups) console.error(`DUPLICATE ${d.pkg}@${d.version}: ${d.holders.join(' vs ')} (${d.sources.join(', ')})`);
  if (dups.length) process.exit(1);
  console.log(`release reservations OK (${sources.length} source(s))`);
}

if (import.meta.url === `file://${process.argv[1]}`) main(process.argv.slice(2));
