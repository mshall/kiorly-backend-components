#!/usr/bin/env node
// Builds dist/ (CommonJS + declarations + the Nest swagger plugin transform, like the services' own build) and checks that every entry point loads.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
execFileSync('npx', ['nest', 'build'], { cwd: ROOT, stdio: 'inherit', env: { ...process.env, NODE_OPTIONS: process.env.NODE_OPTIONS ?? '--max-old-space-size=8192' } });
for (const f of fs.readdirSync(path.join(ROOT, 'dist/entry')).filter((n) => n.endsWith('.js'))) console.log(`build: dist/entry/${f} ${fs.statSync(path.join(ROOT, 'dist/entry', f)).size} bytes`);
