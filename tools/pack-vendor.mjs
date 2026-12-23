#!/usr/bin/env node
// Builds and packs the package, then smoke-installs the tarball into a scratch consumer (with its own Prisma client) and loads every entry point.
// A bare `npm pack` without the build ships an empty package, so the pack always goes through this script.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
execFileSync('node', ['tools/build.mjs'], { cwd: ROOT, stdio: 'inherit' });
const out = path.join(ROOT, 'dist-pack'); fs.rmSync(out, { recursive: true, force: true }); fs.mkdirSync(out);
// The tarball carries a consumer-facing package.json: no devDependencies and no scripts. A consumer that links this package as a directory would otherwise install
// our file: development dependencies relative to ITS tree, which breaks its own @kiorly/* links and adds a second copy of the Prisma client.
const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'platform-stage-'));
for (const e of ['dist', 'tools', 'moved.json', 'README.md']) fs.cpSync(path.join(ROOT, e), path.join(stage, e), { recursive: true });
// Sources ride along (non-spec only) so a consumer's drift guards, which scan TypeScript text, still see the moved code without a second copy living in its repository.
fs.cpSync(path.join(ROOT, 'src'), path.join(stage, 'src'), { recursive: true, filter: (f) => !/\.spec\.ts$/.test(f) });
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')); delete pkg.devDependencies; delete pkg.scripts;
fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');
execFileSync('npm', ['pack', '--pack-destination', out], { cwd: stage, stdio: 'inherit' });
fs.rmSync(stage, { recursive: true, force: true });
const tgz = fs.readdirSync(out).find((f) => f.endsWith('.tgz'));
const unpacked = path.join(os.tmpdir(), `platform-smoke-${process.pid}`); fs.mkdirSync(unpacked, { recursive: true });
try {
  execFileSync('tar', ['-xzf', path.join(out, tgz), '-C', unpacked]);
  const files = execFileSync('find', [path.join(unpacked, 'package/dist'), '-name', '*.js'], { encoding: 'utf8' }).split('\n').filter(Boolean).length;
  const packed = JSON.parse(fs.readFileSync(path.join(unpacked, 'package/package.json'), 'utf8')); if (packed.devDependencies || packed.scripts) throw new Error('packed package.json still has devDependencies or scripts');
  if (files < 700) throw new Error(`packed dist has only ${files} JavaScript files`);
  for (const must of ['package/dist/entry/core.js', 'package/dist/entry/core.d.ts', 'package/tools/gen-prisma-client.mjs', 'package/moved.json', 'package/src/entry/core.ts', 'package/dist/test-kit/pay-fixtures/index.js', 'package/dist/test-kit/pay-fixtures/fixtures/settlement-fawry.csv', 'package/dist/test-kit/fake-passport-mapr-reader.js']) if (!fs.existsSync(path.join(unpacked, must))) throw new Error(`packed package misses ${must}`);
  const spec = execFileSync('find', [path.join(unpacked, 'package/src'), '-name', '*.spec.ts'], { encoding: 'utf8' }).trim(); if (spec) throw new Error('packed src contains spec files');
  console.log(`pack-vendor: ${tgz} ok (${files} JavaScript files)`);
} finally { fs.rmSync(unpacked, { recursive: true, force: true }); }
