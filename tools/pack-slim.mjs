#!/usr/bin/env node
// SLIM PACK of the flag snapshot consumer (W218, AH-C4, additive). One extra tarball, `@kiorly/flag-snapshot`, built from the SAME source files as
// `@kiorly/platform/flag-snapshot` (src/flag-snapshot/**, nothing copied or edited), with no Nest, Prisma, class-validator, pg or jose in its tree: its only
// runtime import besides `node:*` is `@kiorly/contracts` (a peer, the consumer's own copy). A consumer therefore needs neither `tools/dev-setup.mjs`
// (marketplace schema fetch, Prisma client) nor `nest build` nor the whole platform pack.
//   node tools/pack-slim.mjs [--contracts <installed node_modules/@kiorly/contracts>] [--out <dir>] [--clean] [--no-smoke]
// Run from the repository root (this repository) or from a consumer repository with `node <checkout>/tools/pack-slim.mjs --contracts node_modules/@kiorly/contracts --out <dir>`.
// `--contracts` must be an INSTALLED copy (its dependencies, e.g. ajv, resolve beside it): an unpacked tarball fails early with a clear message.
// `--out` never deletes anything: a non-empty `--out` is refused unless `--clean` is given, and even then only the tarball of the same name is overwritten (W230).
// Needs `typescript` and `@types/node` resolvable from the current directory or from this repository (consumers have both). No registry, no network.
// Like pack-vendor.mjs: build first, check the exit code (never pipe it), then smoke-install the tarball in a scratch project and load the entry. A bare `npm pack` is never used.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const SLIM_NAME = '@kiorly/flag-snapshot';
export const SLIM_ENTRY = 'dist/flag-snapshot/flag-snapshot-public';
export const SLIM_TESTKIT = 'dist/flag-snapshot/flag-snapshot.testkit.testutil';
/** Runtime import specifiers a slim `dist` file may contain: relative files, `node:*` built-ins and the contracts peer. Anything else fails the pack. */
export const ALLOWED_BARE = (spec) => spec.startsWith('node:') || spec === '@kiorly/contracts';
/** Source files that ship: the module itself and its test kit, never the contract spec. */
export const isShippedSource = (name) => name.endsWith('.ts') && !name.endsWith('.spec.ts');

/** The consumer-facing package.json: peers only, no devDependencies or scripts (a `file:` consumer would otherwise install our development tree). */
export function slimManifest(rootPkg) {
  return {
    name: SLIM_NAME,
    version: rootPkg.version,
    description: 'Kiorly signed flag snapshot consumer (slim pack of @kiorly/platform/flag-snapshot): signed poll, last-known-good, anti-rollback, sticky OFF, bounded staleness. Same source as the platform module; no Nest or Prisma.',
    license: 'UNLICENSED',
    private: true,
    main: `${SLIM_ENTRY}.js`,
    types: `${SLIM_ENTRY}.d.ts`,
    exports: {
      '.': { types: `./${SLIM_ENTRY}.d.ts`, default: `./${SLIM_ENTRY}.js` },
      './testkit': { types: `./${SLIM_TESTKIT}.d.ts`, default: `./${SLIM_TESTKIT}.js` },
      './package.json': './package.json',
    },
    files: ['dist', 'src', 'README.md'],
    peerDependencies: { '@kiorly/contracts': '*' },
    engines: { node: '>=20' },
  };
}

/** Bare (non-relative) specifiers a compiled CommonJS file requires, plus `import()` calls. */
export function bareRequires(js) {
  const out = new Set();
  for (const m of js.matchAll(/\brequire\(\s*["']([^"']+)["']\s*\)/g)) if (!m[1].startsWith('.')) out.add(m[1]);
  for (const m of js.matchAll(/\bimport\(\s*["']([^"']+)["']\s*\)/g)) if (!m[1].startsWith('.')) out.add(m[1]);
  return [...out];
}

/** Problems of a slim package directory (the unpacked tarball root). Empty list = fit to ship. */
export function slimProblems(dir) {
  const problems = [];
  const need = [`${SLIM_ENTRY}.js`, `${SLIM_ENTRY}.d.ts`, `${SLIM_TESTKIT}.js`, 'package.json', 'README.md', 'src/flag-snapshot/flag-snapshot.consumer.ts'];
  for (const f of need) if (!fs.existsSync(path.join(dir, f))) problems.push(`missing ${f}`);
  if (!fs.existsSync(path.join(dir, 'dist'))) return problems;
  const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
  const files = walk(dir).map((f) => path.relative(dir, f).split(path.sep).join('/'));
  for (const f of files) {
    if (/\.spec\.(ts|js|d\.ts)$/.test(f)) problems.push(`spec file shipped: ${f}`);
    if (f.endsWith('.js') && f.startsWith('dist/')) {
      for (const spec of bareRequires(fs.readFileSync(path.join(dir, f), 'utf8'))) if (!ALLOWED_BARE(spec)) problems.push(`${f} requires ${spec} (only node:* and @kiorly/contracts are allowed)`);
    }
  }
  if (fs.existsSync(path.join(dir, 'package.json'))) {
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.devDependencies || pkg.scripts) problems.push('package.json still has devDependencies or scripts');
    if (pkg.dependencies && Object.keys(pkg.dependencies).length) problems.push('package.json has runtime dependencies (peer @kiorly/contracts only)');
    const peers = Object.keys(pkg.peerDependencies ?? {});
    if (peers.length !== 1 || peers[0] !== '@kiorly/contracts') problems.push(`peerDependencies must be exactly @kiorly/contracts, found ${peers.join(',') || 'none'}`);
  }
  return problems;
}

const arg = (name) => { const i = process.argv.indexOf(name); return i > 0 ? process.argv[i + 1] : undefined; };
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { stdio: ['ignore', 'inherit', 'inherit'], ...opts });

function resolveFrom(bases, spec) {
  for (const b of bases) { try { return createRequire(path.join(b, 'noop.js')).resolve(spec); } catch { /* next base */ } }
  return null;
}

/** The tsc entry of the resolvable `typescript` package: read `bin` from its package.json (always exported, also by TypeScript 7 whose `exports` map hides `bin/tsc`). */
export function resolveTscBin(bases) {
  const pkgFile = resolveFrom(bases, 'typescript/package.json');
  if (!pkgFile) return null;
  const pkg = JSON.parse(fs.readFileSync(pkgFile, 'utf8'));
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.tsc ?? 'bin/tsc';
  const file = path.join(path.dirname(pkgFile), bin);
  return fs.existsSync(file) ? file : null;
}

/** Problem with the `--contracts` directory, or null when it is an installed copy: a package.json and every runtime dependency resolving from its real location. */
export function contractsProblem(dir) {
  if (!fs.existsSync(path.join(dir, 'package.json'))) return `${dir} has no package.json`;
  const real = fs.realpathSync(dir);
  const pkg = JSON.parse(fs.readFileSync(path.join(real, 'package.json'), 'utf8'));
  const req = createRequire(path.join(real, 'noop.js'));
  const missing = Object.keys(pkg.dependencies ?? {}).filter((d) => { try { req.resolve(`${d}/package.json`); return false; } catch (e) { return e?.code !== 'ERR_PACKAGE_PATH_NOT_EXPORTED'; } });
  if (missing.length) return `${dir} is not an installed copy: its dependencies (${missing.join(', ')}) do not resolve beside it. Pass <project>/node_modules/@kiorly/contracts of an npm install, not an unpacked tarball`;
  return null;
}

/** `--out` rule: never delete. A missing or empty directory is fine; a non-empty one needs `--clean`; a file is refused. `explicit` is false for the tool's own default directory. */
export function outProblem(out, { clean, explicit }) {
  if (!fs.existsSync(out)) return null;
  if (!fs.statSync(out).isDirectory()) return `${out} exists and is not a directory`;
  if (fs.readdirSync(out).length === 0 || clean || !explicit) return null;
  return `${out} is not empty; pack-slim never deletes files. Use an empty or new --out and copy the tarball, or pass --clean to write into it (only the tarball of the same name is overwritten, nothing else is touched)`;
}

function main() {
  const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const bases = [process.cwd(), ROOT];
  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
  const out = path.resolve(arg('--out') ?? path.join(ROOT, 'dist-pack-slim'));
  const outBad = outProblem(out, { clean: process.argv.includes('--clean'), explicit: arg('--out') !== undefined });
  if (outBad) throw new Error(`pack-slim: ${outBad}`);
  const contractsArg = arg('--contracts');
  const contracts = [contractsArg, path.join(process.cwd(), 'vendor/kiorly-contracts'), path.join(ROOT, 'vendor/kiorly-contracts')]
    .filter(Boolean).map((p) => path.resolve(p)).find((p) => fs.existsSync(path.join(p, 'package.json')));
  if (!contracts) throw new Error('pack-slim: built @kiorly/contracts not found (pass --contracts <project>/node_modules/@kiorly/contracts, or build vendor/kiorly-contracts first)');
  const contractsBad = contractsProblem(contracts);
  if (contractsBad) throw new Error(`pack-slim: --contracts: ${contractsBad}`);
  const tscBin = resolveTscBin(bases);
  if (!tscBin) throw new Error('pack-slim: typescript is not resolvable from the current directory or this repository');
  const typesNode = resolveFrom(bases, '@types/node/package.json');
  if (!typesNode) throw new Error('pack-slim: @types/node is not resolvable from the current directory or this repository');

  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'flag-snapshot-slim-'));
  let tgz;
  try {
    // 1. the module sources, byte for byte
    const srcDir = path.join(ROOT, 'src/flag-snapshot');
    fs.mkdirSync(path.join(stage, 'src/flag-snapshot'), { recursive: true });
    const shipped = fs.readdirSync(srcDir).filter(isShippedSource);
    for (const f of shipped) fs.copyFileSync(path.join(srcDir, f), path.join(stage, 'src/flag-snapshot', f));
    // 2. compile only these files; @kiorly/contracts resolves to the consumer's own built copy (a link inside the stage)
    fs.mkdirSync(path.join(stage, 'node_modules/@kiorly'), { recursive: true });
    fs.symlinkSync(contracts, path.join(stage, 'node_modules/@kiorly/contracts'), 'dir');
    fs.mkdirSync(path.join(stage, 'node_modules/@types'), { recursive: true });
    fs.symlinkSync(path.dirname(typesNode), path.join(stage, 'node_modules/@types/node'), 'dir');
    fs.writeFileSync(path.join(stage, 'tsconfig.json'), JSON.stringify({
      compilerOptions: { module: 'node16', moduleResolution: 'node16', target: 'ES2022', declaration: true, removeComments: true, esModuleInterop: true, strict: true, isolatedModules: true, skipLibCheck: true, forceConsistentCasingInFileNames: true, noFallthroughCasesInSwitch: true, outDir: './dist', rootDir: './src', types: ['node'] },
      include: ['src/**/*.ts'],
    }, null, 2));
    run('node', [tscBin, '-p', path.join(stage, 'tsconfig.json')], { cwd: stage }); // exit code checked by execFileSync; output is never piped
    // 3. package.json, README, pack
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(slimManifest(rootPkg), null, 2) + '\n');
    fs.writeFileSync(path.join(stage, 'README.md'), `# ${SLIM_NAME} ${rootPkg.version}\n\nSlim pack of \`@kiorly/platform/flag-snapshot\`: the same source files (\`src/flag-snapshot/**\`) compiled on their own. Runtime imports: \`node:*\` and the peer \`@kiorly/contracts\`.\n\nUse: \`import { FlagSnapshotConsumer, flagSnapshotConfigFromEnv, FileFlagSnapshotStore } from '${SLIM_NAME}'\`; test fixtures: \`'${SLIM_NAME}/testkit'\`.\nDocs: docs/FLAG_SNAPSHOT_CONSUMER.md in kiorly-backend-components.\n`);
    fs.rmSync(path.join(stage, 'node_modules'), { recursive: true, force: true });
    fs.rmSync(path.join(stage, 'tsconfig.json'));
    const stagedProblems = slimProblems(stage);
    if (stagedProblems.length) throw new Error(`pack-slim: staged package is not fit to ship:\n  ${stagedProblems.join('\n  ')}`);
    // pack inside the stage, then copy ONE file into `out`: nothing in `out` is ever removed
    const packed = path.join(stage, '.pack'); fs.mkdirSync(packed);
    run('npm', ['pack', '--pack-destination', packed], { cwd: stage });
    const made = fs.readdirSync(packed).filter((f) => f.endsWith('.tgz'));
    if (made.length !== 1) throw new Error('pack-slim: npm pack did not produce exactly one tarball');
    tgz = made[0];
    fs.mkdirSync(out, { recursive: true });
    fs.copyFileSync(path.join(packed, tgz), path.join(out, tgz));
  } finally { fs.rmSync(stage, { recursive: true, force: true }); }
  if (process.argv.includes('--no-smoke')) { console.log(`pack-slim: ${tgz} (smoke skipped)`); return; }
  smoke(path.join(out, tgz), contracts);
  console.log(`pack-slim: ${tgz} ok`);
}

/** Smoke-install: real `npm install` of the tarball in a scratch project, then load the entry and run a signed-snapshot round trip through the test kit. */
function smoke(tgzPath, contracts) {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'flag-snapshot-smoke-'));
  try {
    // inspect the tarball itself first
    const unpacked = path.join(scratch, 'unpacked'); fs.mkdirSync(unpacked);
    execFileSync('tar', ['-xzf', tgzPath, '-C', unpacked]);
    const problems = slimProblems(path.join(unpacked, 'package'));
    if (problems.length) throw new Error(`pack-slim: tarball problems:\n  ${problems.join('\n  ')}`);
    // install into a scratch consumer; contracts is provided as a directory link (the peer, so --legacy-peer-deps: npm must not look for it in a registry), offline
    const proj = path.join(scratch, 'consumer'); fs.mkdirSync(proj);
    fs.writeFileSync(path.join(proj, 'package.json'), JSON.stringify({ name: 'slim-smoke', version: '0.0.0', private: true, dependencies: { [SLIM_NAME]: `file:${tgzPath}`, '@kiorly/contracts': `file:${contracts}` } }));
    execFileSync('npm', ['install', '--no-audit', '--no-fund', '--ignore-scripts', '--no-package-lock', '--legacy-peer-deps'], { cwd: proj, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, npm_config_offline: 'true' } });
    if (fs.existsSync(path.join(proj, 'node_modules/@nestjs')) || fs.existsSync(path.join(proj, 'node_modules/@prisma'))) throw new Error('pack-slim: installing the slim pack pulled Nest or Prisma');
    fs.writeFileSync(path.join(proj, 'smoke.cjs'), SMOKE);
    execFileSync('node', ['smoke.cjs'], { cwd: proj, stdio: ['ignore', 'inherit', 'inherit'] });
  } finally { fs.rmSync(scratch, { recursive: true, force: true }); }
}

const SMOKE = `
const assert = require('node:assert/strict');
const m = require('${SLIM_NAME}');
assert.equal(typeof m.contractsFlagSnapshotCrypto.verifySnapshot, 'function');
const kit = require('${SLIM_NAME}/testkit');
for (const k of ['FlagSnapshotConsumer', 'flagSnapshotConfig', 'flagSnapshotConfigFromEnv', 'FileFlagSnapshotStore', 'MemoryFlagSnapshotStore', 'createDbFlagSnapshotStore', 'validateSnapshotShape']) assert.equal(typeof m[k], 'function', 'missing export ' + k);
(async () => {
  const h = kit.harness();
  assert.equal(h.c.cacheState(), 'COLD');
  h.fx.steps.push(kit.ok(kit.snap(5, [kit.flag('ordinary.x')]), '"e5"'));
  assert.equal(await h.c.refresh('manual'), true);
  assert.equal(h.c.cacheState(), 'FRESH');
  h.fx.steps.push(kit.ok(kit.snap(4, [kit.flag('ordinary.x')]), '"e4"'));
  await h.c.refresh('manual');
  assert.equal(h.c.metrics().rejectedRollback >= 1, true, 'a lower signed version must be refused');
  h.fx.steps.push(kit.ok(kit.snap(9, [kit.flag('ordinary.x')], { sign: false }), '"e9"'));
  await h.c.refresh('manual');
  assert.equal(h.c.meta().version, 5, 'an unsigned snapshot must be kept out');
  console.log('smoke: entry + testkit load, signed round trip, rollback refused, unsigned refused');
})().catch((e) => { console.error(e); process.exit(1); });
`;

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
