// W503 (R1): the per-service client generator must work with BOTH CLI names. Prisma 8 owns the bin `prisma` in a consumer that adopted
// the side-by-side path; Prisma 7 then lives in `@prisma/prisma7` (bin `prisma7`). Consumers that did not rename keep `prisma`.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolvePrismaCli, prismaConfigText } from './prisma-cli.mjs';

const tool = path.join(path.dirname(fileURLToPath(import.meta.url)), 'gen-prisma-client.mjs');
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'w503-cli-'));
const withPrisma7 = (dir) => { const d = path.join(dir, 'node_modules', '@prisma', 'prisma7'); fs.mkdirSync(d, { recursive: true }); fs.writeFileSync(path.join(d, 'package.json'), '{"name":"@prisma/prisma7","version":"7.10.1"}'); };

test('no @prisma/prisma7: the legacy name prisma and prisma/config (unchanged behaviour)', () => {
  const dir = tmp();
  assert.deepEqual(resolvePrismaCli(dir), { bin: 'prisma', configModule: 'prisma/config' });
});

test('@prisma/prisma7 installed in the consumer: prisma7 and @prisma/prisma7/config', () => {
  const dir = tmp(); withPrisma7(dir);
  assert.deepEqual(resolvePrismaCli(dir), { bin: 'prisma7', configModule: '@prisma/prisma7/config' });
});

test('resolution walks up from a nested start directory (out dir inside the repository)', () => {
  const dir = tmp(); withPrisma7(dir);
  const nested = path.join(dir, 'vendor', 'kiorly-prisma-client'); fs.mkdirSync(nested, { recursive: true });
  assert.equal(resolvePrismaCli(nested).bin, 'prisma7');
});

test('an empty or malformed package.json does not count as installed', () => {
  const dir = tmp(); withPrisma7(dir);
  fs.writeFileSync(path.join(dir, 'node_modules', '@prisma', 'prisma7', 'package.json'), '');
  assert.equal(resolvePrismaCli(dir).bin, 'prisma');
});

test('the generated work config imports defineConfig from the module of the chosen CLI', () => {
  assert.match(prismaConfigText({ configModule: 'prisma/config' }), /from 'prisma\/config'/);
  assert.match(prismaConfigText({ configModule: '@prisma/prisma7/config' }), /from '@prisma\/prisma7\/config'/);
  assert.match(prismaConfigText({ configModule: 'prisma/config' }), /schema: 'schema\.prisma'/);
});

for (const [name, installed, bin] of [['legacy consumer', false, 'prisma'], ['renamed consumer', true, 'prisma7']]) {
  test(`gen-prisma-client --print-cli (${name}) reports ${bin} and writes nothing`, () => {
    const dir = tmp(); if (installed) withPrisma7(dir);
    const out = path.join(dir, 'client');
    const res = JSON.parse(execFileSync('node', [tool, '--schema', 'x.prisma', '--out', out, '--print-cli'], { cwd: dir, encoding: 'utf8' }));
    assert.equal(res.bin, bin);
    assert.equal(fs.existsSync(out), false, '--print-cli must not touch the output directory');
  });
}

// The executed command, not just the choice: a fake `npx` on PATH records what the tool runs (no install, no network).
for (const [name, installed, bin, mod] of [['legacy', false, 'prisma', 'prisma/config'], ['renamed', true, 'prisma7', '@prisma/prisma7/config']]) {
  test(`gen-prisma-client runs npx ${bin} generate with a config importing ${mod} (${name})`, () => {
    const dir = tmp(); if (installed) withPrisma7(dir);
    const bindir = path.join(dir, 'fakebin'); fs.mkdirSync(bindir);
    const log = path.join(dir, 'calls.json');
    fs.writeFileSync(path.join(bindir, 'npx'), `#!/usr/bin/env node
const fs = require('node:fs'), path = require('node:path');
const a = process.argv.slice(2); const calls = fs.existsSync(${JSON.stringify(log)}) ? JSON.parse(fs.readFileSync(${JSON.stringify(log)}, 'utf8')) : [];
const i = a.indexOf('--config'); calls.push({ args: a, config: i > 0 ? fs.readFileSync(a[i + 1], 'utf8') : null });
fs.writeFileSync(${JSON.stringify(log)}, JSON.stringify(calls));
if (a[1] === 'generate') { fs.mkdirSync(path.join(process.cwd(), 'gen')); fs.writeFileSync(path.join(process.cwd(), 'gen', 'client.ts'), ''); }
`, { mode: 0o755 });
    const schema = path.join(dir, 'schema.prisma'); fs.writeFileSync(schema, 'generator client {\n  provider = "prisma-client"\n  output = "./x"\n}\n');
    execFileSync('node', [tool, '--schema', schema, '--out', path.join(dir, 'client')], { cwd: dir, env: { ...process.env, PATH: `${bindir}${path.delimiter}${process.env.PATH}` }, stdio: 'pipe' });
    const calls = JSON.parse(fs.readFileSync(log, 'utf8'));
    assert.equal(calls[0].args[0], bin);
    assert.equal(calls[0].args[1], 'generate');
    assert.ok(calls[0].config.includes(`from '${mod}'`), calls[0].config);
    assert.equal(calls[1].args[0], 'tsc');
  });
}
