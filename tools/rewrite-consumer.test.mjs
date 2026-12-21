// Regression test: rewrite-consumer must rewrite an import of a moved file even after that file was already deleted from the consumer
// (the real merge case: the moved files are gone, a conflicting file taken from main still points at them).  node --test tools/
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const HERE = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const moved = JSON.parse(fs.readFileSync(path.join(HERE, 'moved.json'), 'utf8')).moved.filter((m) => m.endsWith('.ts') && !m.endsWith('.spec.ts'));

test('rewrites a relative import of a moved file that is no longer tracked in the consumer', () => {
  const target = moved[0];
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'rewrite-consumer-'));
  try {
    const git = (...a) => execFileSync('git', ['-C', root, ...a], { stdio: 'pipe' });
    git('init', '-q');
    const file = 'apps/api/src/zz-consumer/use.ts';
    fs.mkdirSync(path.join(root, path.dirname(file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), `import { x } from '../${target.replace(/\.ts$/, '')}';\nexport const y = x;\n`);
    git('add', '-A');
    execFileSync('node', [path.join(HERE, 'tools/rewrite-consumer.mjs'), '--root', root], { stdio: 'pipe' });
    const out = fs.readFileSync(path.join(root, file), 'utf8');
    assert.ok(out.includes(`'@kiorly/platform/${target.replace(/\.ts$/, '')}'`), out);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
