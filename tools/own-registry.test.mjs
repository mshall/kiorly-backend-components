// Re-extract safety: tools/extract.mjs deletes every top-level directory under src/ except `test-kit` and rewrites only the extracted files plus own.json `files`.
// A package-only directory (not in moved.json `dirs`) whose files are not all listed in own.json would therefore be deleted by the next routine sync from the
// marketplace. This test fails when such a directory has an unregistered tracked file, or no group in groups.json.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const json = (f) => JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8'));
const moved = new Set(json('moved.json').dirs);
const own = new Set(json('own.json').files);
const groups = Object.entries(json('groups.json')).filter(([k]) => !k.startsWith('_')).flatMap(([, v]) => v);
const tracked = execFileSync('git', ['ls-files', '-z', '--', 'src'], { cwd: ROOT, encoding: 'utf8' }).split('\0').filter(Boolean).map((f) => f.slice(4));
const EXEMPT = new Set(['entry', 'test-kit']); // entry is generated; test-kit is preserved by extract.mjs itself
// Directories this check pins. Add a new package-only directory here when it is created. Other package-only directories that exist today (country-policy,
// media-purge, observability, provider-availability, pay-owner-port spec) are NOT pinned: they fail the same rule at this revision and belong to their owners.
const PINNED = ['admin-runtime'];
const packageOnly = PINNED.filter((d) => !moved.has(d) && !EXEMPT.has(d));

test('pinned directories are package-only and tracked', () => {
  assert.deepEqual(packageOnly, PINNED);
  for (const d of PINNED) assert.ok(tracked.some((f) => f.startsWith(`${d}/`)), `${d} has no tracked file`);
});

for (const dir of packageOnly) {
  test(`package-only directory ${dir}: every tracked file is in own.json`, () => {
    const missing = tracked.filter((f) => f.startsWith(`${dir}/`) && !own.has(f));
    assert.deepEqual(missing, [], `re-extract would delete: ${missing.join(', ')}`);
  });
  test(`package-only directory ${dir}: has a group in groups.json`, () => {
    assert.ok(groups.includes(dir), `${dir} is not in groups.json`);
  });
}
