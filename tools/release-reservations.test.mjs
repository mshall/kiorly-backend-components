import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseReservations, findDuplicateReservations, parseFragment } from './release-reservations.mjs';

const table = (rows) => `# Releases\n<!-- reservations:start -->\n| package | version | holder | status |\n|---|---|---|---|\n${rows.join('\n')}\n<!-- reservations:end -->\n`;

test('parses rows between markers only', () => {
  const t = table(['| @kiorly/platform | 0.111.0 | PR 300 (claude/x) | RESERVED |']);
  const rows = parseReservations(t);
  assert.deepEqual(rows, [{ pkg: '@kiorly/platform', version: '0.111.0', holder: 'PR 300 (claude/x)', status: 'RESERVED' }]);
  assert.throws(() => parseReservations('| @kiorly/platform | 0.1.0 | a | RESERVED |'), /markers/);
});

test('two open PRs reserving the same package+version fail', () => {
  const a = { source: 'PR 300', text: table(['| @kiorly/platform | 0.111.0 | PR 300 | RESERVED |']) };
  const b = { source: 'PR 301', text: table(['| @kiorly/platform | 0.111.0 | PR 301 | RESERVED |']) };
  const dups = findDuplicateReservations([a, b]);
  assert.equal(dups.length, 1);
  assert.equal(dups[0].version, '0.111.0');
  assert.deepEqual(dups[0].holders.sort(), ['PR 300', 'PR 301']);
});

test('same version for different packages, or same holder repeated from main, is fine', () => {
  const a = { source: 'main', text: table(['| @kiorly/platform | 0.110.0 | PR 273 | RELEASED |']) };
  const b = { source: 'PR 300', text: table(['| @kiorly/platform | 0.110.0 | PR 273 | RELEASED |', '| @kiorly/flag-snapshot | 0.110.0 | PR 300 | RESERVED |']) };
  assert.deepEqual(findDuplicateReservations([a, b]), []);
});

test('a PR reserving an already RELEASED version of another holder fails', () => {
  const a = { source: 'main', text: table(['| @kiorly/platform | 0.110.0 | PR 273 | RELEASED |']) };
  const b = { source: 'PR 302', text: table(['| @kiorly/platform | 0.110.0 | PR 302 | RESERVED |']) };
  assert.equal(findDuplicateReservations([a, b]).length, 1);
});

test('rejects non-semver versions', () => {
  assert.throws(() => parseReservations(table(['| @kiorly/platform | latest | PR 1 | RESERVED |'])), /semver/);
});

test('fragment needs package, bump and a body', () => {
  assert.deepEqual(parseFragment('package: @kiorly/platform\nbump: minor\n\nAdds X.\n'), { pkg: '@kiorly/platform', bump: 'minor', body: 'Adds X.' });
  assert.throws(() => parseFragment('package: @kiorly/platform\n\nbody'), /bump/);
  assert.throws(() => parseFragment('package: p\nbump: huge\n\nb'), /bump/);
});

// Q-855: every path where the check did not really run must exit non-zero.
const script = fileURLToPath(new URL('./release-reservations.mjs', import.meta.url));

function run(args, { gh, cwd, entry = script } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rr-'));
  const env = { ...process.env };
  if (gh) {
    writeFileSync(join(dir, 'gh'), `#!/bin/sh\nif [ "$1" = pr ]; then echo '[{"number":7,"headRefOid":"abc"}]'; else echo "${gh}" >&2; exit 1; fi\n`);
    chmodSync(join(dir, 'gh'), 0o755);
    env.PATH = `${dir}:${env.PATH}`;
  }
  if (!cwd) {
    mkdirSync(join(dir, 'docs'));
    writeFileSync(join(dir, 'docs', 'RELEASES.md'), table([]));
  }
  try {
    return spawnSync(process.execPath, [entry, ...args], { cwd: cwd ?? dir, env, encoding: 'utf8' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

test('--open-prs: HTTP 404 means the PR head reserves nothing', () => {
  const r = run(['--open-prs'], { gh: 'gh: Not Found (HTTP 404)' });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /OK \(1 source/);
});

test('--open-prs: any other gh api error fails closed', () => {
  for (const msg of ['gh: API rate limit exceeded (HTTP 403)', 'gh: Bad credentials (HTTP 401)', 'error connecting to api.github.com']) {
    const r = run(['--open-prs'], { gh: msg });
    assert.notEqual(r.status, 0, msg);
    assert.doesNotMatch(r.stdout, /OK/);
  }
});

test('runs when invoked through a symlink', () => {
  const dir = mkdtempSync(join(tmpdir(), 'rr-link-'));
  try {
    symlinkSync(script, join(dir, 'link.mjs'));
    const r = run(['--sources', 'nonexistent-file-xyz.md'], { entry: join(dir, 'link.mjs') });
    assert.notEqual(r.status, 0);
    assert.match(r.stderr, /nonexistent-file-xyz/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('missing or inverted markers throw', () => {
  for (const t of ['# Releases\n', '<!-- reservations:start -->\n', '<!-- reservations:end -->\n', '<!-- reservations:end -->\n<!-- reservations:start -->\n']) {
    assert.throws(() => parseReservations(t), /markers/);
  }
});

test('--sources with no file fails', () => {
  const r = run(['--sources']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /at least one file/);
});

// B4: a row the parser cannot read must fail the check, never be skipped.
test('unreadable reservation rows throw instead of being skipped', () => {
  for (const row of [
    '| @kiorly/platform | 0.111.0 | PR 2 | RESERVED',
    '@kiorly/platform | 0.111.0 | PR 2 | RESERVED |',
    '| `@kiorly/platform` | 0.111.0 | PR 2 | RESERVED |',
    '| @Kiorly/Platform | 0.111.0 | PR 2 | RESERVED |',
    '| @kiorly/platform | 0.111.0 |  | RESERVED |',
    '| @kiorly/platform | 0.111.0 | PR 2 | RESERVED | extra |',
    '- @kiorly/platform 0.111.0',
  ]) {
    assert.throws(() => parseReservations(table([row])), /reservation/, row);
  }
});

test('an unknown flag fails instead of silently checking less', () => {
  const r = run(['--open-pr']);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /unknown argument/);
});
