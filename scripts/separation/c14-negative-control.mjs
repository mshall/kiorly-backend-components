#!/usr/bin/env node
// AH-C2 criterion 14 negative control for backend-components (queue row Q-453, step C14-4): the step run by
// .github/workflows/c14-negative-control.yml. Port of the Clinic control (scripts/separation/c14-negative-control.mjs), adapted to this repo:
// the `ci-required` job in ci.yml is the always-running aggregate. It calls the workspace composite
// mshall/kiorly-workspace/.github/actions/aggregate at a pinned sha. That composite is inline bash in action.yml, so the control checks the
// public workspace repo out read-only at the SAME bound sha (the workflow pin, verified equal to the pin ci.yml uses) and executes the
// composite's own `run: |` script with the NEEDS payload read from the ci-required job's `needs:` list in ci.yml at the run head. Nothing is
// vendored or reimplemented. The criterion 14 bypass scanner lives only in the public Clinic repo; it is checked out read-only at
// CLINIC_SCANNER.ref (verified against the checkout head) and applied to ci.yml at this head and to an in-memory seeded copy.
// It proves, at the checked-out candidate head, that the two gates criterion 14 relies on CAN go red, by feeding each one a seeded
// violation and requiring a red verdict, after a clean baseline that must be green (an always-red gate proves nothing):
//   1. the `ci-required` aggregate: the pinned composite script spawned with NEEDS = every needed job `success` (and DOCS_ONLY=false, the
//      composite default) must exit 0; the same NEEDS with the first non-changes mandatory job `failure` must exit nonzero.
//   2. the bypass scanner: ci.yml as checked out must scan without throwing and without the seeded id; an in-memory copy with one seeded
//      `continue-on-error: true` job under jobs: must report exactly the new id `ci.yml#c14-seeded-bypass:continue-on-error`.
// Positive controls run first, in this one step: GITHUB_SHA is 40 hex and equals git rev-parse HEAD; the aggregate checkout head equals the
// pin in ci.yml; the scanner checkout head equals the pinned Clinic commit; both clean baselines are green; the seeded id is absent before.
// Exit polarity is inverted on purpose, because this is a NEGATIVE control:
//   exit 1  RED: every precondition held and both gates went red on the seeded violations (the expected, wanted outcome).
//   exit 0  NOT RED: a gate stayed green on its seeded violation, or a precondition failed (no GITHUB_SHA, tree not at the run head,
//           aggregate checkout missing or at another sha, aggregate not green on the clean baseline, scanner missing or unreadable,
//           scanner baseline already reports the seeded id), or anything threw. The run is then green and the criterion 14 inventory counts
//           it under negative_controls_not_red, so every unexpected path is fail-closed.
// Reads the working tree only: no network, no write, no secrets. The aggregate script gets PATH, NEEDS and DOCS_ONLY only (no GITHUB_STEP_SUMMARY).
import { execFileSync, spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const SEEDED_JOB = 'c14-seeded-bypass';
const CI_WORKFLOW = 'ci.yml';
const AGGREGATE_JOB = 'ci-required';

/** The public workspace composite checked out by the workflow; `ref` is the pin ci.yml uses for `aggregate@...` at this head. */
export const WORKSPACE_AGGREGATE = Object.freeze({
  repo: 'mshall/kiorly-workspace',
  ref: '88d1e5c71857eff6a2c2fd537da72728a1a9774f',
  dir: 'c14-workspace-aggregate',
  action: '.github/actions/aggregate/action.yml',
});

/** The Clinic scanner the workflow checks out; `ref` is the Q-451 scanner pin (Clinic blob c0ede6eafb9f02dbb1129562f89e28e2062b9cdb). */
export const CLINIC_SCANNER = Object.freeze({
  repo: 'mshall/kiorly-clinic',
  ref: '51101b8a50a6106de57295a8c59853947fce7bff',
  dir: 'c14-clinic-scanner',
  files: Object.freeze(['scripts/separation/ci-gate-inventory.mjs', 'scripts/separation/ci-negative-control-reader.mjs', 'scripts/ci/docs-only/allowlist.mjs']),
});

/** Lines of one job block (same or deeper indentation than its body) inside a workflow file. */
function jobLines(text, job, file = CI_WORKFLOW) {
  const lines = text.split('\n');
  const at = lines.findIndex((l) => new RegExp(`^\\s+${job}:\\s*$`).test(l));
  if (at < 0) throw new Error(`${file}: no ${job} job`);
  const ind = lines[at].length - lines[at].trimStart().length;
  const out = [];
  for (let n = at + 1; n < lines.length; n++) {
    const l = lines[n];
    if (l.trim() !== '' && l.length - l.trimStart().length <= ind) break;
    out.push(l);
  }
  return out;
}

/** Mandatory job names of the ci-required job in ci.yml (`needs: [a, b]`, single line). */
export function ciRequiredNeeds(text) {
  const job = jobLines(text, AGGREGATE_JOB);
  const matches = job.map((l) => /^\s+needs:\s*\[([^\]]*)\]\s*$/.exec(l)).filter(Boolean);
  if (matches.length !== 1) throw new Error(`${CI_WORKFLOW}: ${AGGREGATE_JOB} has no single-line needs list`);
  const names = matches[0][1].split(',').map((s) => s.trim()).filter(Boolean);
  if (names.length === 0 || !names.every((s) => /^[A-Za-z0-9_-]+$/.test(s))) throw new Error(`${CI_WORKFLOW}: ${AGGREGATE_JOB} needs list is empty or has an invalid job name`);
  if (new Set(names).size !== names.length) throw new Error(`${CI_WORKFLOW}: ${AGGREGATE_JOB} needs list repeats a job`);
  return names;
}

/** The sha ci-required pins the workspace aggregate composite to in ci.yml (`uses: mshall/kiorly-workspace/.github/actions/aggregate@<sha>`). */
export function aggregatePin(text) {
  const job = jobLines(text, AGGREGATE_JOB);
  const prefix = `${WORKSPACE_AGGREGATE.repo}/.github/actions/aggregate@`;
  const uses = job.map((l) => /^\s+(?:- )?uses:\s*(\S+)\s*(?:#.*)?$/.exec(l)).map((m) => (m ? m[1] : null)).filter(Boolean);
  const hits = uses.filter((u) => u.startsWith(prefix));
  if (hits.length !== 1) throw new Error(`${CI_WORKFLOW}: ${AGGREGATE_JOB} does not call ${prefix.slice(0, -1)} exactly once`);
  const pin = hits[0].slice(prefix.length);
  if (!/^[0-9a-f]{40}$/.test(pin)) throw new Error(`${CI_WORKFLOW}: the aggregate composite is not pinned to a 40 hex sha`);
  return pin;
}

/** The composite's own inline bash script (`run: |` block) read verbatim from the pinned workspace action.yml checkout. */
export function extractAggregateScript(text) {
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  const starts = lines.map((l, i) => (/^(\s*)run:\s*\|\s*$/.test(l) ? i : -1)).filter((i) => i >= 0);
  if (starts.length !== 1) throw new Error(`${WORKSPACE_AGGREGATE.action}: expected exactly one run: | block, found ${starts.length}`);
  const at = starts[0];
  const runIndent = /^(\s*)/.exec(lines[at])[1].length;
  const body = [];
  for (let n = at + 1; n < lines.length; n++) {
    const l = lines[n];
    if (l.trim() === '') { body.push(''); continue; }
    if (l.length - l.trimStart().length <= runIndent) break;
    body.push(l);
  }
  while (body.length > 0 && body[0].trim() === '') body.shift();
  while (body.length > 0 && body[body.length - 1].trim() === '') body.pop();
  if (body.length === 0) throw new Error(`${WORKSPACE_AGGREGATE.action}: run: | block is empty`);
  const base = Math.min(...body.filter((l) => l.trim() !== '').map((l) => l.length - l.trimStart().length));
  const script = body.map((l) => l.slice(base)).join('\n');
  if (!script.includes('NEEDS') || !script.includes('DOCS_ONLY')) throw new Error(`${WORKSPACE_AGGREGATE.action}: run: | block is not the ci-required aggregate script`);
  return script;
}

/** ci.yml with one seeded continue-on-error job inserted as the first entry under the single top-level `jobs:` key (in memory only). */
export function seedBypass(text) {
  const lines = text.split('\n');
  const at = lines.map((l, i) => (/^jobs:\s*$/.test(l) ? i : -1)).filter((i) => i >= 0);
  if (at.length !== 1) throw new Error(`${CI_WORKFLOW}: exactly one top-level jobs: key expected`);
  const first = lines.slice(at[0] + 1).find((l) => l.trim() !== '' && !l.trim().startsWith('#'));
  const ind = first ? first.length - first.trimStart().length : 0;
  if (ind === 0) throw new Error(`${CI_WORKFLOW}: cannot read the job indentation under jobs:`);
  const p = ' '.repeat(ind);
  const job = [`${p}${SEEDED_JOB}:`, `${p}  runs-on: ubuntu-latest`, `${p}  continue-on-error: true`, `${p}  steps:`, `${p}    - run: echo seeded`];
  return [...lines.slice(0, at[0] + 1), ...job, ...lines.slice(at[0] + 1)].join('\n');
}

export function runControl({
  root,
  env = process.env,
  scan,
  scannerHead,
  workspaceHead,
  aggregateActionPath = join(root, WORKSPACE_AGGREGATE.dir, WORKSPACE_AGGREGATE.action),
} = {}) {
  const lines = [];
  const notRed = (why) => { lines.push(`NEGATIVE CONTROL NOT RED: ${why}`); return { red: false, code: 0, lines }; };
  try {
    // Positive control P1: the checked-out tree is the dispatched run head.
    const expected = env.GITHUB_SHA;
    if (!/^[0-9a-f]{40}$/.test(expected ?? '')) return notRed('GITHUB_SHA is not a 40 hex sha, so the run head is unknown');
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
    if (head !== expected) return notRed(`checked-out tree ${head.slice(0, 9)} is not the run head ${expected.slice(0, 9)}`);
    lines.push(`candidate head ${head}`);

    const wfText = readFileSync(join(root, '.github', 'workflows', CI_WORKFLOW), 'utf8');
    const needs = ciRequiredNeeds(wfText);
    const pin = aggregatePin(wfText);
    if (pin !== WORKSPACE_AGGREGATE.ref) return notRed(`${CI_WORKFLOW} pins the aggregate composite at ${pin.slice(0, 9)}, not the control pin ${WORKSPACE_AGGREGATE.ref.slice(0, 9)}`);
    if (workspaceHead !== pin) return notRed(`aggregate composite checkout ${String(workspaceHead).slice(0, 9)} is not the pinned ${WORKSPACE_AGGREGATE.repo}@${pin.slice(0, 9)}`);
    lines.push(`aggregate composite: ${WORKSPACE_AGGREGATE.repo}@${pin} ${WORKSPACE_AGGREGATE.action} (read from the pinned checkout)`);

    const script = extractAggregateScript(readFileSync(aggregateActionPath, 'utf8'));
    const aggregate = (failed) => spawnSync('bash', ['-c', script], {
      cwd: root, encoding: 'utf8',
      env: {
        PATH: env.PATH ?? process.env.PATH,
        NEEDS: JSON.stringify(Object.fromEntries(needs.map((j) => [j, { result: j === failed ? 'failure' : 'success' }]))),
        DOCS_ONLY: 'false',
      },
    });

    if (typeof scan !== 'function') return notRed(`bypass scanner unavailable (no ${CLINIC_SCANNER.dir} checkout of ${CLINIC_SCANNER.repo})`);
    if (scannerHead !== CLINIC_SCANNER.ref) return notRed(`bypass scanner checkout ${String(scannerHead).slice(0, 9)} is not the pinned ${CLINIC_SCANNER.repo}@${CLINIC_SCANNER.ref.slice(0, 9)}`);
    lines.push(`bypass scanner: scanWorkflowExclusions of ${CLINIC_SCANNER.repo}@${CLINIC_SCANNER.ref}`);

    // Positive controls P2 and P3, before any seeded input: both gates are green on the unmodified tree at this head.
    const clean = aggregate(null);
    if (clean.status !== 0) return notRed(`ci-required aggregate is not green on the clean baseline (exit ${clean.status})`);
    lines.push(`positive control: ci-required aggregate green on the clean baseline (${needs.length} jobs success, exit 0)`);
    const seededId = `${CI_WORKFLOW}#${SEEDED_JOB}:continue-on-error`;
    const base = scan(CI_WORKFLOW, wfText).map((e) => e.id);
    if (base.includes(seededId)) return notRed(`baseline already reports ${seededId}`);
    lines.push(`positive control: bypass scanner reads ${CI_WORKFLOW} (${base.length} existing exclusions, ${seededId} absent)`);
    lines.push('positive control: all baselines green; seeding violations');

    // N1: the real aggregate script must reject one mandatory gate failure; the first non-changes gate is the seeded job.
    const target = needs.find((j) => j !== 'changes') ?? needs[0];
    const seeded = aggregate(target);
    if (seeded.status === 0) return notRed(`ci-required aggregate stayed green with ${target}=failure seeded`);
    lines.push(`ci-required aggregate: RED on seeded ${target}=failure (exit ${seeded.status}, clean baseline exit 0)`);

    // N2: the real Clinic bypass scanner must report the seeded continue-on-error job in the in-memory copy of ci.yml.
    const found = scan(CI_WORKFLOW, seedBypass(wfText)).map((e) => e.id).filter((id) => !base.includes(id));
    if (!found.includes(seededId)) return notRed(`bypass scanner missed the seeded ${seededId}`);
    lines.push(`bypass scanner: RED on seeded ${seededId}`);
    lines.push('NEGATIVE CONTROL RED: both gates went red on the seeded violations at the candidate head (expected failure)');
    return { red: true, code: 1, lines };
  } catch (e) {
    return notRed(`control could not run: ${String(e?.message ?? e).split('\n')[0]}`);
  }
}

/** The pinned aggregate composite checkout under the repo root (sparse checkout by the workflow); missing or elsewhere yields no head (NOT RED). */
function loadWorkspace(root) {
  const dir = join(root, WORKSPACE_AGGREGATE.dir);
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).trim();
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    if (resolve(top) !== resolve(dir)) return {};
    return { workspaceHead: head, aggregateActionPath: join(dir, WORKSPACE_AGGREGATE.action) };
  } catch {
    return {};
  }
}

/** The pinned Clinic scanner from its sparse checkout under the repo root; a missing or unreadable checkout yields no scanner (NOT RED). */
async function loadScanner(root) {
  const dir = join(root, CLINIC_SCANNER.dir);
  try {
    const top = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' }).trim();
    const head = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8' }).trim();
    if (resolve(top) !== resolve(dir)) return {};
    const mod = await import(pathToFileURL(join(dir, 'scripts', 'separation', 'ci-gate-inventory.mjs')).href);
    return { scan: mod.scanWorkflowExclusions, scannerHead: head };
  } catch {
    return {};
  }
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..');
  const r = runControl({ root, ...loadWorkspace(root), ...(await loadScanner(root)) });
  for (const l of r.lines) console.log(l);
  if (!r.red) console.log('::error::c14 negative control did not go red; criterion 14 counts this run under negative_controls_not_red');
  process.exitCode = r.code;
}
