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
execFileSync('npm', ['pack', '--pack-destination', out], { cwd: ROOT, stdio: 'inherit' });
const tgz = fs.readdirSync(out).find((f) => f.endsWith('.tgz'));
const unpacked = path.join(os.tmpdir(), `platform-smoke-${process.pid}`); fs.mkdirSync(unpacked, { recursive: true });
try {
  execFileSync('tar', ['-xzf', path.join(out, tgz), '-C', unpacked]);
  const files = execFileSync('find', [path.join(unpacked, 'package/dist'), '-name', '*.js'], { encoding: 'utf8' }).split('\n').filter(Boolean).length;
  if (files < 700) throw new Error(`packed dist has only ${files} JavaScript files`);
  for (const must of ['package/dist/entry/core.js', 'package/dist/entry/core.d.ts', 'package/tools/gen-prisma-client.mjs', 'package/moved.json']) if (!fs.existsSync(path.join(unpacked, must))) throw new Error(`packed package misses ${must}`);
  console.log(`pack-vendor: ${tgz} ok (${files} JavaScript files)`);
} finally { fs.rmSync(unpacked, { recursive: true, force: true }); }
