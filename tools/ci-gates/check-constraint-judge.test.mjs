import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { judgeCheckConstraints, normalizeDefinition, CHECK_SQL } from './check-constraint-judge.mjs';

const CLI = path.join(path.dirname(fileURLToPath(import.meta.url)), 'check-constraint-judge.mjs');
const TODAY = '2026-12-28';
const base = () => ([
  { table: 'A', name: 'A_amount_nonneg', definition: 'CHECK (("amountMinor" >= 0))', validated: true },
  { table: 'A', name: 'A_status_chk', definition: "CHECK ((status = ANY (ARRAY['X'::text, 'Y'::text])))", validated: true },
  { table: 'B', name: 'B_approver_required_check', definition: 'CHECK (("approvedBy" IS NOT NULL))', validated: false },
]);
const goldenOf = (rows, patch = (e) => e) => {
  const constraints = rows.map((r) => patch({ ...r, ...(r.validated ? {} : { expires: '2027-03-31', reason: 'pending VALIDATE migration' }) }));
  return JSON.stringify({ count: constraints.length, constraints });
};
const GOLDEN = goldenOf(base());
const judge = (rows, golden = GOLDEN, today = TODAY) => judgeCheckConstraints(rows, golden, { today });
const mutate = (fn) => { const r = base(); fn(r); return r; };

test('identical rows pass; whitespace-only definition differences pass', () => {
  assert.deepEqual(judge(base()), []);
  assert.deepEqual(judge(base().map((r) => ({ ...r, definition: r.definition.replace(/ /g, '   ') }))), []);
  assert.equal(normalizeDefinition(' a \n b '), 'a b');
});

test('mutant: renamed constraint with the same count fails (one unlisted, one missing)', () => {
  const e = judge(mutate((r) => { r[0].name = 'A_amount_renamed'; }));
  assert.equal(e.length, 2);
  assert.match(e.join('\n'), /unlisted CHECK constraint: A\.A_amount_renamed/);
  assert.match(e.join('\n'), /missing CHECK constraint .*A\.A_amount_nonneg/);
});

test('mutant: changed definition fails', () => {
  const e = judge(mutate((r) => { r[0].definition = r[0].definition.replace('>= 0', '>= 1'); }));
  assert.match(e.join('\n'), /CHECK definition drift on A\.A_amount_nonneg/);
});

test('mutant: dropped row fails', () => {
  assert.match(judge(mutate((r) => { r.pop(); })).join('\n'), /missing CHECK constraint .*B\.B_approver_required_check/);
});

test('mutant: added row fails', () => {
  assert.match(judge(mutate((r) => { r.push({ table: 'C', name: 'C_chk', definition: 'CHECK ((x > 0))', validated: true }); })).join('\n'), /unlisted CHECK constraint: C\.C_chk/);
});

test('mutant: validated flag flip fails in both directions', () => {
  assert.match(judge(mutate((r) => { r[0].validated = false; })).join('\n'), /validated flag drift on A\.A_amount_nonneg: database validated=false, expected true/);
  assert.match(judge(mutate((r) => { r[2].validated = true; })).join('\n'), /validated flag drift on B\.B_approver_required_check: database validated=true, expected false/);
});

test('mutant: duplicate database row fails', () => {
  assert.match(judge(mutate((r) => { r.push({ ...r[0] }); })).join('\n'), /duplicate CHECK in the database: A\.A_amount_nonneg/);
});

test('NOT VALID entries: need expires and reason, fail after expiry, no expires on validated entries', () => {
  const noExpiry = goldenOf(base(), (e) => { if (!e.validated) delete e.expires; return e; });
  assert.match(judge(base(), noExpiry).join('\n'), /needs an explicit expires/);
  const noReason = goldenOf(base(), (e) => { if (!e.validated) delete e.reason; return e; });
  assert.match(judge(base(), noReason).join('\n'), /needs a reason/);
  assert.match(judge(base(), GOLDEN, '2027-04-01').join('\n'), /expired on 2027-03-31/);
  assert.deepEqual(judge(base(), GOLDEN, '2027-03-31'), []);
  const badDate = goldenOf(base(), (e) => { if (!e.validated) e.expires = 'soon'; return e; });
  assert.match(judge(base(), badDate).join('\n'), /needs an explicit expires/);
  const stale = goldenOf(base(), (e) => { if (e.validated) e.expires = '2027-01-01'; return e; });
  assert.match(judge(base(), stale).join('\n'), /validated but still carries an expires/);
});

test('golden problems fail closed: bad JSON, no array, count mismatch, duplicate, malformed entry', () => {
  assert.match(judge(base(), 'not json')[0], /not valid JSON/);
  assert.match(judge(base(), '{}')[0], /no constraints array/);
  const g = JSON.parse(GOLDEN);
  assert.match(judge(base(), JSON.stringify({ ...g, count: 99 })).join('\n'), /count assertion failed/);
  assert.match(judge(base(), JSON.stringify({ ...g, count: 4, constraints: [...g.constraints, g.constraints[0]] })).join('\n'), /duplicate entry/);
  assert.match(judge(base(), JSON.stringify({ count: 1, constraints: [{ table: 'A' }] })).join('\n'), /malformed/);
});

test('unreadable actual rows fail closed: null, empty set, malformed row (validated not boolean)', () => {
  assert.match(judge(null).join('\n'), /could not be read/);
  assert.match(judge([]).join('\n'), /no CHECK constraints/);
  assert.match(judge(mutate((r) => { r[0].validated = 't'; })).join('\n'), /malformed/);
});

test('CHECK_SQL is parameterised on the schema', () => { assert.match(CHECK_SQL, /nspname = \$1/); });

const run = (args) => spawnSync(process.execPath, [CLI, ...args], { encoding: 'utf8' });
const tmp = (name, text) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), 'ccj-')); const f = path.join(d, name); fs.writeFileSync(f, text); return f; };

test('CLI: exit 0 on equal, 1 on mutant, 2 on usage or unreadable input', () => {
  const g = tmp('g.json', GOLDEN);
  const ok = run(['--golden', g, '--rows', tmp('r.json', JSON.stringify(base())), '--today', TODAY]);
  assert.equal(ok.status, 0, ok.stderr);
  assert.match(ok.stdout, /OK, 3 CHECK constraints equal the golden/);
  const bad = run(['--golden', g, '--rows', tmp('r.json', JSON.stringify(mutate((r) => { r.pop(); }))), '--today', TODAY]);
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /missing CHECK constraint/);
  assert.equal(run([]).status, 2);
  assert.equal(run(['--golden', g]).status, 2);
  assert.equal(run(['--golden', g, '--rows', tmp('r.json', 'nope')]).status, 2);
  assert.equal(run(['--golden', '/nonexistent', '--rows', g]).status, 2);
  assert.equal(run(['--golden', g, '--rows', g, '--today', 'x']).status, 2);
  const sql = run(['--print-sql', '--schema', 'app']);
  assert.equal(sql.status, 0);
  assert.match(sql.stdout, /nspname = 'app'/);
});
