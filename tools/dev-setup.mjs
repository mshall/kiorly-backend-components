#!/usr/bin/env node
// Developer / CI setup of this repository: pinned libraries, a Prisma client generated from the marketplace schema at the pinned source commit (dev only,
// never committed: the schema has exactly one home), then npm ci.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const run = (cmd, args, opts = {}) => execFileSync(cmd, args, { cwd: ROOT, stdio: 'inherit', ...opts });
const moved = JSON.parse(fs.readFileSync(path.join(ROOT, 'moved.json'), 'utf8'));
run('node', ['tools/libs.mjs']);
// schema at the pinned commit (blob only)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'schema-'));
try {
  const g = (...a) => execFileSync('git', ['-C', tmp, ...a], { stdio: ['ignore', 'pipe', 'inherit'], maxBuffer: 1 << 28 });
  g('init', '-q'); g('fetch', '-q', '--depth', '1', '--filter=blob:none', (moved.schemaSource ?? moved.source).repo, (moved.schemaSource ?? moved.source).sha);
  fs.mkdirSync(path.join(ROOT, '.dev'), { recursive: true });
  fs.writeFileSync(path.join(ROOT, '.dev/schema.prisma'), g('show', 'FETCH_HEAD:apps/api/prisma/schema.prisma'));
} finally { fs.rmSync(tmp, { recursive: true, force: true }); }
// placeholder so `npm ci` can link the file: dependency; the generator replaces it
fs.mkdirSync(path.join(ROOT, '.dev/prisma-client'), { recursive: true });
fs.writeFileSync(path.join(ROOT, '.dev/prisma-client/package.json'), JSON.stringify({ name: '@kiorly/prisma-client', version: '0.0.0-placeholder' }));
run('npm', ['install', '--no-audit', '--no-fund']);
run('node', ['tools/gen-prisma-client.mjs', '--schema', '.dev/schema.prisma', '--out', '.dev/prisma-client']);
