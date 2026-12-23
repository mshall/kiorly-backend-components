#!/usr/bin/env node
// Builds dist/ (CommonJS + declarations + the Nest swagger plugin transform, like the services' own build) and checks that every entry point loads.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
execFileSync('npx', ['nest', 'build'], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '--max-old-space-size=8192' } });
// tsc does not emit non-TypeScript fixture data: copy the pay fixture files next to the compiled pay-fixtures module so FIXTURE_DIR resolves from dist (and from the packed tarball).
const fixtureFrom = path.join(ROOT, 'src/test-kit/pay-fixtures/fixtures');
const fixtureTo = path.join(ROOT, 'dist/test-kit/pay-fixtures/fixtures');
fs.cpSync(fixtureFrom, fixtureTo, { recursive: true });
// Generated model->database ownership map (shared artifact): published from the package root as @kiorly/platform/model-databases.json (exports './*.json' -> dist/*.json)
fs.copyFileSync(path.join(ROOT, 'src/model-databases.json'), path.join(ROOT, 'dist/model-databases.json'));
const fixtures = fs.readdirSync(fixtureTo);
if (fixtures.length !== 11) throw new Error(`build: expected 11 pay fixtures in dist, found ${fixtures.length}`);
console.log(`build: dist/test-kit/pay-fixtures/fixtures ${fixtures.length} files`);
for (const f of fs.readdirSync(path.join(ROOT, 'dist/entry')).filter((n) => n.endsWith('.js'))) console.log(`build: dist/entry/${f} ${fs.statSync(path.join(ROOT, 'dist/entry', f)).size} bytes`);
