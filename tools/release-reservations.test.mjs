import test from 'node:test';
import assert from 'node:assert/strict';
import { parseReservations, findDuplicateReservations, parseFragment } from './release-reservations.mjs';

const table = (rows) => `# Releases\n<!-- reservations:start -->\n| package | version | holder | status |\n|---|---|---|---|\n${rows.join('\n')}\n<!-- reservations:end -->\n`;

test('parses rows between markers only', () => {
  const t = table(['| @kiorly/platform | 0.111.0 | PR 300 (claude/x) | RESERVED |']);
  const rows = parseReservations(t);
  assert.deepEqual(rows, [{ pkg: '@kiorly/platform', version: '0.111.0', holder: 'PR 300 (claude/x)', status: 'RESERVED' }]);
  assert.deepEqual(parseReservations('| @kiorly/platform | 0.1.0 | a | RESERVED |'), []);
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
