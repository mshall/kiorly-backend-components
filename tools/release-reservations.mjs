#!/usr/bin/env node
// Release coordination: fails when two sources (main + open PRs) reserve the same package+version
// for different holders. Pure functions are unit-tested; the CLI is a thin wrapper.
//   node tools/release-reservations.mjs                 check docs/RELEASES.md alone
//   node tools/release-reservations.mjs --open-prs      also compare against every open PR head (needs gh)
//   node tools/release-reservations.mjs --sources a.md b.md   compare explicit files (offline)
import { readFileSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const START = '<!-- reservations:start -->';
const END = '<!-- reservations:end -->';
const SEMVER = /^\d+\.\d+\.\d+$/;
const PACKAGE = /^(@[a-z0-9-]+\/)?[a-z0-9][a-z0-9._-]*$/;
const BUMPS = new Set(['patch', 'minor', 'major']);

export function parseReservations(text) {
  const s = text.indexOf(START);
  const e = text.indexOf(END);
  // A typo in a marker must not turn into an empty (passing) table.
  if (s < 0 || e < s) throw new Error('reservation markers missing or out of order');
  const rows = [];
  for (const raw of text.slice(s + START.length, e).split('\n')) {
    const line = raw.trim();
    if (!line) continue;
    const cells = line.split('|').map((c) => c.trim());
    // Anything other than a full four-cell row is an error: a skipped row would hide a duplicate.
    if (cells.length !== 6 || cells[0] !== '' || cells[5] !== '') throw new Error(`unreadable reservation row: "${line}"`);
    if (/^:?-+:?$/.test(cells[1]) || cells[1] === 'package') continue;
    const [, pkg, version, holder, status] = cells;
    if (!PACKAGE.test(pkg) || !holder || !status) throw new Error(`unreadable reservation row: "${line}"`);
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
  return execFileSync('gh', args, { encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
}

function openPrSources() {
  const prs = JSON.parse(gh(['pr', 'list', '--state', 'open', '--limit', '200', '--json', 'number,headRefOid']));
  const out = [];
  for (const pr of prs) {
    try {
      const text = gh(['api', '-H', 'Accept: application/vnd.github.raw', `repos/{owner}/{repo}/contents/docs/RELEASES.md?ref=${pr.headRefOid}`]);
      out.push({ source: `PR ${pr.number}`, text });
    } catch (err) {
      // Only a PR head without docs/RELEASES.md reserves nothing; auth, rate limit and network errors fail the check.
      if (!String(err.stderr ?? '').includes('(HTTP 404)')) {
        throw new Error(`cannot read docs/RELEASES.md of PR ${pr.number}: ${String(err.stderr || err.message).trim()}`);
      }
    }
  }
  return out;
}

function main(argv) {
  const sourcesAt = argv.indexOf('--sources');
  const unknown = argv.filter((a, n) => a !== '--open-prs' && a !== '--sources' && (a.startsWith('-') || sourcesAt < 0 || n < sourcesAt));
  if (unknown.length) throw new Error(`unknown argument: ${unknown.join(' ')}`);
  const sources = [];
  const i = argv.indexOf('--sources');
  if (i >= 0) {
    const files = argv.slice(i + 1).filter((a) => !a.startsWith('--'));
    if (!files.length) throw new Error('--sources needs at least one file');
    for (const f of files) sources.push({ source: f, text: readFileSync(f, 'utf8') });
  } else sources.push({ source: 'docs/RELEASES.md', text: readFileSync('docs/RELEASES.md', 'utf8') });
  if (argv.includes('--open-prs')) sources.push(...openPrSources());
  const dups = findDuplicateReservations(sources);
  for (const d of dups) console.error(`DUPLICATE ${d.pkg}@${d.version}: ${d.holders.join(' vs ')} (${d.sources.join(', ')})`);
  if (dups.length) process.exit(1);
  console.log(`release reservations OK (${sources.length} source(s))`);
}

// Compare real paths so a symlinked invocation still runs the check.
if (process.argv[1] && realpathSync(fileURLToPath(import.meta.url)) === realpathSync(process.argv[1])) {
  main(process.argv.slice(2));
}
