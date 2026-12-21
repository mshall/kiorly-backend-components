#!/usr/bin/env node
// Builds the shared @kiorly/* libraries from the pinned commits in libs.lock.json into vendor/ (gitignored). Public repositories, no credentials, no registry.
//   node scripts/libs.mjs            build what is missing or stale
//   node scripts/libs.mjs --check    fail when vendor/ does not match libs.lock.json (CI runs this after the build step)
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// ONE copy of this tool exists (in @kiorly/platform). A service repository that consumes the package calls it from the package checkout at its pinned commit:
//   node <package>/tools/libs.mjs --root <service repository>            libs + the package itself into <root>/vendor/ (libs.lock.json: "platform": {repo, ref}), plus a placeholder client
//   node <package>/tools/libs.mjs --root <service repository> --prisma-client   the service's own @kiorly/prisma-client from its schema (libs.lock.json: "prismaClient": {schema}); run after `npm install`
// The package's own CI and the developer setup call it without --root (its own libs.lock.json).
const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const rootArg = process.argv.indexOf('--root');
const ROOT = rootArg > 0 ? path.resolve(process.argv[rootArg + 1]) : PKG;
const lockFile = JSON.parse(fs.readFileSync(path.join(ROOT, 'libs.lock.json'), 'utf8'));
const lock = lockFile.libs;
const VENDOR = path.join(ROOT, 'vendor');
const STAMP = path.join(VENDOR, '.built.json');
const stamps = fs.existsSync(STAMP) ? JSON.parse(fs.readFileSync(STAMP, 'utf8')) : {};
const tgz = (name, v) => path.join(VENDOR, `kiorly-${name}-${v}.tgz`);
const libDir = (name) => path.join(VENDOR, `kiorly-${name}`);
const fresh = (name, l) => fs.existsSync(path.join(libDir(name), 'package.json')) && stamps[name] === l.ref;
const schemaStamp = () => (lockFile.prismaClient ? createHash('sha256').update(fs.readFileSync(path.join(ROOT, lockFile.prismaClient.schema))).digest('hex').slice(0, 16) : '');
const run = (cmd, cwd) => execFileSync(cmd[0], cmd.slice(1), { cwd, stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, HUSKY: '0' } });

if (process.argv.includes('--prisma-client')) {
  if (!lockFile.prismaClient) { console.error('libs: libs.lock.json has no prismaClient entry'); process.exit(2); }
  run(['node', path.join(PKG, 'tools/gen-prisma-client.mjs'), '--schema', path.join(ROOT, lockFile.prismaClient.schema), '--out', path.join(VENDOR, 'kiorly-prisma-client')], ROOT);
  stamps.prismaClient = schemaStamp(); // The package itself, for a service repository: built from THIS checkout (the caller fetched it at lock.platform.ref) and installed as a directory like the libraries.
if (lockFile.platform && ROOT !== PKG && !(fs.existsSync(path.join(libDir('platform'), 'package.json')) && stamps.platform === lockFile.platform.ref)) {
  const head = fs.existsSync(path.join(PKG, '.git')) ? execFileSync('git', ['-C', PKG, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : undefined;
  if (head !== lockFile.platform.ref) throw new Error(`platform: this checkout is ${head ?? 'not a git checkout'}, libs.lock.json pins ${lockFile.platform.ref}`);
  run(['node', 'tools/dev-setup.mjs'], PKG); run(['node', 'tools/pack-vendor.mjs'], PKG);
  const built = fs.readdirSync(path.join(PKG, 'dist-pack')).find((f) => f.endsWith('.tgz'));
  fs.rmSync(libDir('platform'), { recursive: true, force: true }); fs.mkdirSync(libDir('platform'), { recursive: true });
  execFileSync('tar', ['-xzf', path.join(PKG, 'dist-pack', built), '-C', libDir('platform'), '--strip-components=1']);
  stamps.platform = lockFile.platform.ref; console.log(`libs: built platform from ${lockFile.platform.ref.slice(0, 10)}`);
}
// placeholder so `npm install` can link the file: dependency; --prisma-client replaces it with the generated client
if (lockFile.prismaClient && !fs.existsSync(path.join(libDir('prisma-client'), 'package.json'))) { fs.mkdirSync(libDir('prisma-client'), { recursive: true }); fs.writeFileSync(path.join(libDir('prisma-client'), 'package.json'), JSON.stringify({ name: '@kiorly/prisma-client', version: '0.0.0-placeholder' })); }
fs.writeFileSync(STAMP, JSON.stringify(stamps, null, 1) + '\n');
  console.log('libs: built the service Prisma client'); process.exit(0);
}
if (process.argv.includes('--check')) {
  const stale = Object.entries(lock).filter(([n, l]) => !fresh(n, l)).map(([n]) => n);
  if (lockFile.platform && ROOT !== PKG && !(fs.existsSync(path.join(VENDOR, 'kiorly-platform/package.json')) && stamps.platform === lockFile.platform.ref)) stale.push('platform');
  if (lockFile.prismaClient && !(fs.existsSync(path.join(VENDOR, 'kiorly-prisma-client/dist')) && stamps.prismaClient === schemaStamp())) stale.push('prisma-client');
  if (stale.length) { console.error(`libs: vendor/ is missing or stale for: ${stale.join(', ')} (run node scripts/libs.mjs)`); process.exit(1); }
  console.log('libs: OK'); process.exit(0);
}
fs.mkdirSync(VENDOR, { recursive: true });
for (const [name, l] of Object.entries(lock)) {
  if (fresh(name, l)) { console.log(`libs: ${name} ${l.version} up to date`); continue; }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `kiorly-lib-${name}-`));
  try {
    const git = (...a) => execFileSync('git', ['-C', tmp, ...a], { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 30 });
    git('init', '-q'); git('fetch', '-q', '--depth', '1', '--filter=blob:none', l.repo, l.ref);
    // dir "@<suffix>" = the one top-level directory whose name ends with <suffix> (the engines package folder predates the rename and its name is not repeated in this repository)
    const top = l.dir.startsWith('@') ? git('ls-tree', '--name-only', 'FETCH_HEAD').toString().split('\n').filter((n) => n.endsWith(l.dir.slice(1))) : [];
    if (l.dir.startsWith('@') && top.length !== 1) throw new Error(`${name}: expected one top-level directory ending with ${l.dir.slice(1)}, found ${top.length}`);
    const dirName = l.dir.startsWith('@') ? top[0] : l.dir;
    const tar = execFileSync('git', ['-C', tmp, 'archive', 'FETCH_HEAD', ...(l.paths ?? []), ...(l.dir.startsWith('@') ? [dirName] : [])], { maxBuffer: 1 << 30 });
    execFileSync('tar', ['-x', '-C', tmp], { input: tar });
    const dir = path.join(tmp, dirName);
    const pkg = JSON.parse(fs.readFileSync(path.join(dir, 'package.json'), 'utf8'));
    if (pkg.version !== l.version) throw new Error(`${name}: commit ${l.ref} has version ${pkg.version}, lock says ${l.version}`);
    run(l.install, dir); run(l.build, dir);
    const out = fs.mkdtempSync(path.join(tmp, 'pack-'));
    run(['npm', 'pack', '--pack-destination', out], dir);
    const built = fs.readdirSync(out).find((f) => f.endsWith('.tgz'));
    fs.copyFileSync(path.join(out, built), tgz(name, l.version));
    // installed as a directory (file:../../vendor/kiorly-<name>): the lockfile then carries no tarball hash, so a different zlib on another machine cannot break `npm ci`
    fs.rmSync(libDir(name), { recursive: true, force: true }); fs.mkdirSync(libDir(name), { recursive: true });
    execFileSync('tar', ['-xzf', tgz(name, l.version), '-C', libDir(name), '--strip-components=1']);
    // a directory dependency must not drag the library's own development dependencies into the consumer's install
    const pj = path.join(libDir(name), 'package.json'); const lp = JSON.parse(fs.readFileSync(pj, 'utf8')); if (lp.devDependencies) { delete lp.devDependencies; fs.writeFileSync(pj, JSON.stringify(lp, null, 2) + '\n'); }
    stamps[name] = l.ref;
    console.log(`libs: built ${name} ${l.version} from ${l.ref.slice(0, 10)}`);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
// The package itself, for a service repository: built from THIS checkout (the caller fetched it at lock.platform.ref) and installed as a directory like the libraries.
if (lockFile.platform && ROOT !== PKG && !(fs.existsSync(path.join(libDir('platform'), 'package.json')) && stamps.platform === lockFile.platform.ref)) {
  const head = fs.existsSync(path.join(PKG, '.git')) ? execFileSync('git', ['-C', PKG, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim() : undefined;
  if (head !== lockFile.platform.ref) throw new Error(`platform: this checkout is ${head ?? 'not a git checkout'}, libs.lock.json pins ${lockFile.platform.ref}`);
  run(['node', 'tools/dev-setup.mjs'], PKG); run(['node', 'tools/pack-vendor.mjs'], PKG);
  const built = fs.readdirSync(path.join(PKG, 'dist-pack')).find((f) => f.endsWith('.tgz'));
  fs.rmSync(libDir('platform'), { recursive: true, force: true }); fs.mkdirSync(libDir('platform'), { recursive: true });
  execFileSync('tar', ['-xzf', path.join(PKG, 'dist-pack', built), '-C', libDir('platform'), '--strip-components=1']);
  stamps.platform = lockFile.platform.ref; console.log(`libs: built platform from ${lockFile.platform.ref.slice(0, 10)}`);
}
// placeholder so `npm install` can link the file: dependency; --prisma-client replaces it with the generated client
if (lockFile.prismaClient && !fs.existsSync(path.join(libDir('prisma-client'), 'package.json'))) { fs.mkdirSync(libDir('prisma-client'), { recursive: true }); fs.writeFileSync(path.join(libDir('prisma-client'), 'package.json'), JSON.stringify({ name: '@kiorly/prisma-client', version: '0.0.0-placeholder' })); }
fs.writeFileSync(STAMP, JSON.stringify(stamps, null, 1) + '\n');
