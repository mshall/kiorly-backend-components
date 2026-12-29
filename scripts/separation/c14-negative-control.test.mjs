// Offline tests for the AH-C2 criterion 14 negative control (queue row Q-453): the step script
// scripts/separation/c14-negative-control.mjs and its dispatch-only workflow .github/workflows/c14-negative-control.yml.
// No network, no secret, no database. The aggregate script is the real inline bash of the workspace composite
// mshall/kiorly-workspace/.github/actions/aggregate at its pinned sha, mirrored byte-for-byte in test-fixtures/c14 and verified by its
// git blob sha (production reads the pinned checkout, never the fixture). The Clinic bypass scanner is replaced by a stand-in that
// reports `continue-on-error` jobs the same way; its real checkout is tested only by the workflow wiring and in the pinned repository.
// Run: node --test scripts/separation/c14-negative-control.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '..', '..');
const SCRIPT = join(HERE, 'c14-negative-control.mjs');
const WORKFLOW = join(ROOT, '.github', 'workflows', 'c14-negative-control.yml');
const CI = readFileSync(join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8');
const HEAD = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: ROOT, encoding: 'utf8' }).trim();
const SEEDED_ID = 'ci.yml#c14-seeded-bypass:continue-on-error';
const ACTION_FIXTURE_PATH = join(ROOT, 'test-fixtures', 'c14', 'workspace-aggregate-action-88d1e5c7.yml');
const ACTION_FIXTURE = readFileSync(ACTION_FIXTURE_PATH);
const load = () => import('./c14-negative-control.mjs');

/** Stand-in for the Clinic scanWorkflowExclusions: one `<file>#<job>:continue-on-error` id per job that sets it to anything but false. */
function fakeScan(file, text) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => /^jobs:\s*$/.test(l));
  if (at < 0) throw new Error(`${file}: no jobs:`);
  const out = []; let job = null;
  for (const l of lines.slice(at + 1)) {
    const j = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(l);
    if (j) { job = j[1]; continue; }
    const c = /^\s+continue-on-error:\s*(\S+)/.exec(l);
    if (job && c && c[1] !== 'false') out.push({ id: `${file}#${job}:continue-on-error`, kind: 'continue-on-error' });
  }
  return out;
}

async function control(overrides = {}) {
  const { runControl, CLINIC_SCANNER, WORKSPACE_AGGREGATE } = await load();
  return runControl({
    root: ROOT,
    env: { PATH: process.env.PATH, GITHUB_SHA: HEAD },
    scan: fakeScan,
    scannerHead: CLINIC_SCANNER.ref,
    workspaceHead: WORKSPACE_AGGREGATE.ref,
    aggregateActionPath: ACTION_FIXTURE_PATH,
    ...overrides,
  });
}

/** Temp composite action.yml carrying a fake bash body for the aggregate negative paths (NEEDS / DOCS_ONLY are the real script's tokens). */
function fakeAction(body) {
  const dir = mkdtempSync(join(tmpdir(), 'c14-bc-'));
  const file = join(dir, 'action.yml');
  const indented = body.split('\n').map((l) => `        ${l}`).join('\n');
  writeFileSync(file, ['name: fake aggregate', 'runs:', '  using: composite', '  steps:', '    - shell: bash', '      run: |', indented, ''].join('\n'));
  return { file, clean: () => rmSync(dir, { recursive: true, force: true }) };
}

// ---------------------------------------------------------------- the control step

test('RED at the test head: the real ci-required aggregate and the bypass scanner both reject their seeded violations (exit 1)', async () => {
  const r = await control();
  assert.equal(r.red, true, r.lines.join('\n'));
  assert.equal(r.code, 1);
  assert.ok(r.lines.some((l) => /^ci-required aggregate: RED on seeded tree-gate=failure \(exit [1-9]/.test(l)), r.lines.join('\n'));
  assert.ok(r.lines.includes(`bypass scanner: RED on seeded ${SEEDED_ID}`), r.lines.join('\n'));
  assert.match(r.lines.at(-1), /^NEGATIVE CONTROL RED: /);
});

test('the positive control runs first in the same step: both baselines are green before any seeded input', async () => {
  const r = await control();
  const firstSeeded = r.lines.findIndex((l) => /RED on seeded/.test(l));
  const positives = r.lines.map((l, i) => [l, i]).filter(([l]) => /^positive control: /.test(l));
  assert.equal(positives.length, 3, r.lines.join('\n'));
  assert.ok(positives.every(([, i]) => i < firstSeeded), r.lines.join('\n'));
  assert.ok(positives.some(([l]) => /ci-required aggregate green on the clean baseline/.test(l)));
  assert.ok(positives.some(([l]) => /bypass scanner reads ci\.yml/.test(l)));
});

test('NOT RED (exit 0) when GITHUB_SHA is missing or not 40 hex', async () => {
  for (const sha of [undefined, '', 'abc', HEAD.slice(0, 39)]) {
    const r = await control({ env: { PATH: process.env.PATH, ...(sha === undefined ? {} : { GITHUB_SHA: sha }) } });
    assert.equal(r.red, false); assert.equal(r.code, 0);
    assert.match(r.lines.at(-1), /^NEGATIVE CONTROL NOT RED: GITHUB_SHA/);
  }
});

test('NOT RED when the checked-out tree is not the run head', async () => {
  const other = HEAD.replace(/^./, (c) => (c === '0' ? '1' : '0'));
  const r = await control({ env: { PATH: process.env.PATH, GITHUB_SHA: other } });
  assert.equal(r.red, false); assert.equal(r.code, 0);
  assert.match(r.lines.at(-1), /is not the run head/);
});

test('NOT RED when the bypass scanner is missing or is not the pinned Clinic scanner', async () => {
  const missing = await control({ scan: undefined });
  assert.equal(missing.red, false); assert.match(missing.lines.at(-1), /bypass scanner/);
  const moved = await control({ scannerHead: 'f'.repeat(40) });
  assert.equal(moved.red, false); assert.match(moved.lines.at(-1), /not the pinned/);
});

test('NOT RED when the aggregate composite checkout is missing or not at the pin ci.yml uses', async () => {
  const missing = await control({ workspaceHead: undefined });
  assert.equal(missing.red, false); assert.equal(missing.code, 0);
  assert.match(missing.lines.at(-1), /aggregate composite checkout/);
  const moved = await control({ workspaceHead: 'f'.repeat(40) });
  assert.equal(moved.red, false); assert.equal(moved.code, 0);
  assert.match(moved.lines.at(-1), /not the pinned/);
});

test('NOT RED when the aggregate action file is missing or unreadable', async () => {
  const r = await control({ aggregateActionPath: join(ROOT, 'test-fixtures', 'c14', 'does-not-exist.yml') });
  assert.equal(r.red, false); assert.equal(r.code, 0);
  assert.match(r.lines.at(-1), /^NEGATIVE CONTROL NOT RED: control could not run:/);
});

test('NOT RED when the aggregate stays green on the seeded failure (a gate that cannot go red)', async () => {
  const agg = fakeAction('# fake aggregate fixture: NEEDS DOCS_ONLY\nexit 0');
  try {
    const r = await control({ aggregateActionPath: agg.file });
    assert.equal(r.red, false); assert.equal(r.code, 0);
    assert.match(r.lines.at(-1), /stayed green with tree-gate=failure seeded/);
  } finally { agg.clean(); }
});

test('NOT RED when the aggregate is already red on the clean baseline (an always-red gate proves nothing)', async () => {
  const agg = fakeAction('# fake aggregate fixture: NEEDS DOCS_ONLY\nexit 1');
  try {
    const r = await control({ aggregateActionPath: agg.file });
    assert.equal(r.red, false); assert.equal(r.code, 0);
    assert.match(r.lines.at(-1), /not green on the clean baseline/);
  } finally { agg.clean(); }
});

test('NOT RED when the bypass scanner misses the seeded continue-on-error job', async () => {
  const r = await control({ scan: () => [] });
  assert.equal(r.red, false); assert.equal(r.code, 0);
  assert.match(r.lines.at(-1), /bypass scanner missed the seeded ci\.yml#c14-seeded-bypass:continue-on-error/);
});

test('NOT RED when the scanner baseline already reports the seeded id, or the scanner throws', async () => {
  const pre = await control({ scan: (f, t) => [...fakeScan(f, t), { id: SEEDED_ID, kind: 'continue-on-error' }] });
  assert.equal(pre.red, false); assert.match(pre.lines.at(-1), /baseline already reports/);
  const boom = await control({ scan: () => { throw new Error('workflow ci.yml not parseable: tab indentation'); } });
  assert.equal(boom.red, false); assert.equal(boom.code, 0);
  assert.match(boom.lines.at(-1), /control could not run: workflow ci\.yml not parseable/);
});

// ---------------------------------------------------------------- pure helpers

test('fixture is the exact workspace aggregate action.yml at the pinned sha; control pins match ci.yml', async () => {
  const { WORKSPACE_AGGREGATE, CLINIC_SCANNER, aggregatePin } = await load();
  const blobSha = createHash('sha1').update(`blob ${ACTION_FIXTURE.length}\0`).update(ACTION_FIXTURE).digest('hex');
  assert.equal(blobSha, 'ac60a784158d86349738944f2b738a781d8c3224');
  assert.equal(WORKSPACE_AGGREGATE.repo, 'mshall/kiorly-workspace');
  assert.equal(WORKSPACE_AGGREGATE.ref, '88d1e5c71857eff6a2c2fd537da72728a1a9774f');
  assert.equal(WORKSPACE_AGGREGATE.action, '.github/actions/aggregate/action.yml');
  assert.equal(aggregatePin(CI), WORKSPACE_AGGREGATE.ref);
  assert.equal(CLINIC_SCANNER.repo, 'mshall/kiorly-clinic');
  assert.equal(CLINIC_SCANNER.ref, '51101b8a50a6106de57295a8c59853947fce7bff');
  assert.deepEqual([...CLINIC_SCANNER.files], [
    'scripts/separation/ci-gate-inventory.mjs',
    'scripts/separation/ci-negative-control-reader.mjs',
    'scripts/ci/docs-only/allowlist.mjs',
  ]);
});

test('ciRequiredNeeds reads the needs of the ci-required job in ci.yml and never includes the control', async () => {
  const { ciRequiredNeeds } = await load();
  const needs = ciRequiredNeeds(CI);
  assert.ok(needs.length >= 8, JSON.stringify(needs));
  assert.equal(needs[0], 'changes');
  for (const j of ['tree-gate', 'typecheck', 'unit', 'outbox-db', 'pack-and-boot-proof', 'consumer-guard', 'package-guards', 'cycle-gate', 'gitleaks']) assert.ok(needs.includes(j), j);
  assert.equal(new Set(needs).size, needs.length);
  assert.ok(!needs.includes('c14-negative-control'));
});

test('ciRequiredNeeds refuses a workflow without a ci-required job or without its single-line list', async () => {
  const { ciRequiredNeeds } = await load();
  assert.throws(() => ciRequiredNeeds('name: x\non:\n  push:\njobs:\n  a:\n    runs-on: ubuntu-latest\n'), /no ci-required job/);
  assert.throws(() => ciRequiredNeeds('jobs:\n  ci-required:\n    runs-on: ubuntu-latest\n'), /needs/);
  assert.throws(() => ciRequiredNeeds('jobs:\n  ci-required:\n    needs:\n      - a\n'), /no single-line needs list/);
});

test('aggregatePin reads the single pinned workspace aggregate call of ci-required', async () => {
  const { aggregatePin, WORKSPACE_AGGREGATE } = await load();
  assert.equal(aggregatePin(CI), WORKSPACE_AGGREGATE.ref);
  assert.throws(() => aggregatePin(CI.replace(`aggregate@${WORKSPACE_AGGREGATE.ref}`, 'aggregate@main')), /40 hex sha/);
  assert.throws(() => aggregatePin('jobs:\n  ci-required:\n    runs-on: ubuntu-latest\n'), /does not call/);
});

test('extractAggregateScript takes the composite run script verbatim from the pinned action.yml', async () => {
  const { extractAggregateScript } = await load();
  const script = extractAggregateScript(ACTION_FIXTURE.toString('utf8'));
  assert.match(script, /^set -uo pipefail$/m);
  assert.match(script, /to_entries\[\].*@tsv/);
  assert.match(script, /DOCS_ONLY/);
  assert.match(script, /NEEDS/);
  assert.match(script, /exit 1/);
  assert.equal(script.split('\n')[0], 'set -uo pipefail');
  assert.throws(() => extractAggregateScript('name: x\n'), /exactly one run: \| block/);
  assert.throws(() => extractAggregateScript('runs:\n  using: composite\n  steps:\n    - shell: bash\n      run: |\n        echo hi\n'), /not the ci-required aggregate script/);
});

test('seedBypass adds exactly one continue-on-error job and leaves the input untouched', async () => {
  const { seedBypass, SEEDED_JOB } = await load();
  assert.equal(SEEDED_JOB, 'c14-seeded-bypass');
  const seeded = seedBypass(CI);
  assert.notEqual(seeded, CI);
  assert.equal(seeded.split('\n').length, CI.split('\n').length + 5);
  const added = fakeScan('ci.yml', seeded).map((e) => e.id).filter((id) => !fakeScan('ci.yml', CI).map((e) => e.id).includes(id));
  assert.deepEqual(added, [SEEDED_ID]);
  assert.throws(() => seedBypass('name: x\n'), /jobs:/);
});

// ---------------------------------------------------------------- CLI polarity

test('CLI: no GITHUB_SHA exits 0 (NOT RED) and prints the ::error:: alarm line', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /NEGATIVE CONTROL NOT RED/);
  assert.match(r.stdout, /::error::c14 negative control did not go red/);
});

test('CLI: at the run head but without the pinned workspace and Clinic checkouts exits 0 (fail closed, never red by accident)', () => {
  const r = spawnSync(process.execPath, [SCRIPT], { cwd: ROOT, encoding: 'utf8', env: { PATH: process.env.PATH, GITHUB_SHA: HEAD } });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /NEGATIVE CONTROL NOT RED: .*aggregate composite checkout/);
  assert.match(r.stdout, /::error::c14 negative control did not go red/);
});

// ---------------------------------------------------------------- the workflow

const wf = () => readFileSync(WORKFLOW, 'utf8');
const body = (text) => text.split('\n').filter((l) => l.trim() !== '' && !l.trim().startsWith('#'));
const block = (text, key) => { const ls = text.split('\n'); const at = ls.findIndex((l) => l === `${key}:`); assert.ok(at >= 0, `top-level ${key}:`); const out = []; for (const l of ls.slice(at + 1)) { if (/^\S/.test(l)) break; if (l.trim() !== '' && !l.trim().startsWith('#')) out.push(l); } return out; };

test('workflow: workflow_dispatch is the only trigger (no push, pull_request, schedule; no inputs)', () => {
  const text = wf();
  assert.deepEqual(block(text, 'on'), ['  workflow_dispatch:']);
  assert.doesNotMatch(body(text).join('\n'), /\b(pull_request|pull_request_target|push|schedule|workflow_call|workflow_run|merge_group):/);
});

test('workflow: top-level permissions contents: read only, no job-level permissions, no secrets or tokens', () => {
  const text = wf();
  assert.deepEqual(block(text, 'permissions'), ['  contents: read']);
  assert.equal(body(text).filter((l) => /^\s*permissions:/.test(l)).length, 1);
  assert.doesNotMatch(body(text).join('\n'), /secrets\.|\bsecrets:|github\.token|GITHUB_TOKEN|\btoken:/);
});

test('workflow: one job named c14-negative-control, no bypass shape, actions pinned by sha, credentials never persisted', () => {
  const text = wf();
  assert.match(text, /^name: c14-negative-control$/m);
  assert.deepEqual(block(text, 'jobs').filter((l) => /^ {2}\S/.test(l)), ['  c14-negative-control:']);
  assert.doesNotMatch(body(text).join('\n'), /continue-on-error|^\s+if:|\|\||exit 0|set \+e/m);
  const uses = [...text.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 2 && uses.every((u) => /@[0-9a-f]{40}$/.test(u)), uses.join(', '));
  const checkouts = uses.filter((u) => u.startsWith('actions/checkout@')).length;
  assert.equal([...text.matchAll(/persist-credentials: false/g)].length, checkouts);
  assert.match(text, /run: node scripts\/separation\/c14-negative-control\.mjs\s*$/m);
});

test('workflow: the aggregate composite and the Clinic scanner are checked out public, read-only, at the exact pins the script verifies', async () => {
  const { CLINIC_SCANNER, WORKSPACE_AGGREGATE } = await load();
  const text = wf();
  assert.match(WORKSPACE_AGGREGATE.ref, /^[0-9a-f]{40}$/);
  assert.match(CLINIC_SCANNER.ref, /^[0-9a-f]{40}$/);
  assert.match(text, new RegExp(`repository: ${WORKSPACE_AGGREGATE.repo}\\n\\s+ref: ${WORKSPACE_AGGREGATE.ref}\\n\\s+path: ${WORKSPACE_AGGREGATE.dir}\\n`));
  assert.match(text, new RegExp(`^\\s+${WORKSPACE_AGGREGATE.action.replace(/[.]/g, '\\.')}$`, 'm'));
  assert.match(text, new RegExp(`repository: ${CLINIC_SCANNER.repo}\\n\\s+ref: ${CLINIC_SCANNER.ref}\\n\\s+path: ${CLINIC_SCANNER.dir}\\n`));
  for (const f of CLINIC_SCANNER.files) assert.match(text, new RegExp(`^\\s+${f.replace(/[.]/g, '\\.')}$`, 'm'));
});

test('workflow: never a required check (ci.yml defines no such job and ci-required does not need it), and the test is wired into ci.yml', async () => {
  const { ciRequiredNeeds } = await load();
  assert.ok(!ciRequiredNeeds(CI).includes('c14-negative-control'));
  assert.doesNotMatch(CI, /^ {2}c14-negative-control:/m);
  assert.doesNotMatch(CI, /c14-negative-control\.yml/);
  assert.match(CI, /node --test scripts\/separation\/c14-negative-control\.test\.mjs/);
});

test('ci.yml keeps every existing job and the required check name ci-required', () => {
  for (const j of ['changes', 'tree-gate', 'typecheck', 'unit', 'outbox-db', 'pack-and-boot-proof', 'package-guards', 'consumer-guard', 'cycle-gate', 'gitleaks', 'ci-required']) {
    assert.match(CI, new RegExp(`^ {2}${j}:`, 'm'), j);
  }
  assert.match(CI, /^ {2}ci-required:\n {4}name: ci-required$/m);
});
